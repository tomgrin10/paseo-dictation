// The engine worker: a separate node process that holds the model, so unloading it hands all of its
// memory back, a crash never takes the plugin down, and it can run at its own CPU priority.
// It's a string because the plugin's server code ships as one bundle; engine.ts writes it to disk.
//
// Protocol, one JSON object per line. In: {"id":1,"pcm":"<base64 16 kHz PCM16>"}.
// Out: {"ready":true,"loadMs":n} once, then {"id":1,"text":"..."} or {"id":1,"error":"..."}.
// {"fatal":"..."} when the model can't load. DICTATION_WORKER_CONFIG carries the model (JSON).
export const WORKER_SOURCE = String.raw`"use strict";
const readline = require("node:readline");
const config = JSON.parse(process.env.DICTATION_WORKER_CONFIG || "{}");
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
let recognizer;
let online = false;
// sherpa-onnx stops Whisper after 6 tokens per second of audio (csrc/offline-whisper-greedy-search-decoder.cc:193 in
// v1.12.28). Hebrew needs 7 to 10, so dense Hebrew came back cut off mid-word. 10 s of trailing silence raises the cap
// to 12 tokens a second for a 10 s part (18 for 5 s). Sherpa already adds 1000 zero frames (10 s) after the audio
// before the encoder (offline-recognizer-whisper-impl.h:109), so the worker sets tailPaddings to 50 and the encoder
// runs on about as many frames as before: no extra time. Sherpa keeps at most 29.5 s and warns from there: stop at 29 s.
const WHISPER_PAD_SAMPLES = 16000 * 10;
const WHISPER_MAX_SAMPLES = 16000 * 29;
const WHISPER_TAIL_FRAMES = 50;
function padForWhisper(samples) {
  const length = Math.min(samples.length + WHISPER_PAD_SAMPLES, WHISPER_MAX_SAMPLES);
  if (length <= samples.length) return samples;
  const padded = new Float32Array(length);
  padded.set(samples);
  return padded;
}
// sherpa-onnx strips invalid UTF-8 from each Whisper token on its own before joining them
// (csrc/offline-recognizer-impl.cc:863, called per token from offline-recognizer-whisper-impl.h:175). Whisper's
// byte-level tokens split many Hebrew letters in two (" מבין" is " \xd7\x9e\xd7" + "\x91" + "\xd7\x99\xd7\x9f"),
// so those letters vanished. The worker gives sherpa a copy of the tokens file where every byte is the valid
// character U+E000+byte, and turns the text back into bytes here.
// The copy lives in the plugin's data dir (never next to Paseo's model files), named by the hash of the model's tokens
// file, so a changed model gets a new copy; older copies are removed.
function byteTokensFile(source) {
  const fs = require("node:fs");
  const path = require("node:path");
  const dataDir = path.resolve(config.dataDir);
  const modelDir = path.resolve(config.dir);
  if (dataDir === modelDir || dataDir.startsWith(modelDir + path.sep)) throw new Error("The tokens copy can't go in the model's folder.");
  const original = fs.readFileSync(source);
  const hash = require("node:crypto").createHash("sha256").update(original).digest("hex").slice(0, 16);
  const name = "whisper-byte-tokens-" + hash + ".txt";
  const target = path.join(dataDir, name);
  if (fs.existsSync(target)) return target;
  const lines = original.toString("utf8").split("\n").filter(Boolean).map((line) => {
    const space = line.lastIndexOf(" ");
    const bytes = Buffer.from(line.slice(0, space), "base64");
    return Buffer.from(String.fromCodePoint(...Array.from(bytes, (b) => 0xe000 + b)), "utf8").toString("base64") + line.slice(space);
  });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(target + ".tmp", lines.join("\n") + "\n");
  fs.renameSync(target + ".tmp", target);
  for (const old of fs.readdirSync(dataDir)) if (old.startsWith("whisper-byte-tokens-") && old !== name) fs.rmSync(path.join(dataDir, old), { force: true });
  return target;
}
function textFromByteTokens(text) {
  const bytes = [];
  for (const char of text) {
    const code = char.codePointAt(0);
    if (code >= 0xe000 && code <= 0xe0ff) bytes.push(code - 0xe000);
  }
  return new TextDecoder().decode(Uint8Array.from(bytes));
}
// Whisper fills silence with standalone dots ("The end. … … …"), and every Whisper part ends in silence (padForWhisper).
// Dots on their own at the very end are dropped; dots attached to a word ("I don't know…") or inside the text stay.
function dropTrailingDots(text) {
  return text.replace(/(?:^|\s)(?:…|\.{3,})[….]*(?:\s+(?:…|\.{3,})[….]*)*\s*$/u, "");
}
try {
  const started = Date.now();
  const sherpa = require(config.sherpa);
  const file = (name) => require("node:path").join(config.dir, name);
  const f = config.files;
  const modelConfig = { tokens: config.family === "whisper" ? byteTokensFile(file(f.tokens)) : file(f.tokens), numThreads: config.threads || 4, provider: "cpu", debug: 0 };
  const transducer = () => ({ encoder: file(f.encoder), decoder: file(f.decoder), joiner: file(f.joiner) });
  const featConfig = { sampleRate: 16000, featureDim: 80 };
  if (config.family === "online_transducer") {
    // A streaming zipformer: each part is fed as a whole, then flushed with a short silence.
    modelConfig.transducer = transducer();
    recognizer = new sherpa.OnlineRecognizer({ featConfig, modelConfig, decodingMethod: "greedy_search" });
    online = true;
  } else {
    if (config.family === "whisper") modelConfig.whisper = { encoder: file(f.encoder), decoder: file(f.decoder), language: config.language || "", task: "transcribe", tailPaddings: WHISPER_TAIL_FRAMES };
    else if (config.family === "nemo_transducer") { modelConfig.transducer = transducer(); modelConfig.modelType = "nemo_transducer"; }
    else if (config.family === "transducer") modelConfig.transducer = transducer();
    else if (config.family === "sense_voice") modelConfig.senseVoice = { model: file(f.model), language: config.language || "", useInverseTextNormalization: 1 };
    else if (config.family === "dolphin") modelConfig.dolphin = { model: file(f.model) };
    else if (config.family === "nemo_ctc") modelConfig.nemoCtc = { model: file(f.model) };
    else throw new Error("unknown model family " + config.family);
    recognizer = new sherpa.OfflineRecognizer({ featConfig, modelConfig, decodingMethod: "greedy_search" });
  }
  send({ ready: true, loadMs: Date.now() - started });
} catch (error) {
  send({ fatal: String(error && error.message || error) });
  process.exit(1);
}
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let job;
  try { job = JSON.parse(line); } catch { return; }
  try {
    const bytes = Buffer.from(job.pcm, "base64");
    const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.length / 2));
    const samples = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768;
    const stream = recognizer.createStream();
    stream.acceptWaveform({ sampleRate: 16000, samples: config.family === "whisper" ? padForWhisper(samples) : samples });
    if (online) {
      stream.acceptWaveform({ sampleRate: 16000, samples: new Float32Array(Math.round(16000 * 0.66)) });
      stream.inputFinished();
      while (recognizer.isReady(stream)) recognizer.decode(stream);
    } else recognizer.decode(stream);
    const result = recognizer.getResult(stream);
    const text = typeof result === "string" ? result : (result && result.text) || "";
    send({ id: job.id, text: config.family === "whisper" ? dropTrailingDots(textFromByteTokens(text)) : text });
  } catch (error) {
    send({ id: job.id, error: String(error && error.message || error) });
  }
});
lines.on("close", () => process.exit(0));
`;
