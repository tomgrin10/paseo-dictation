// The engine worker: a separate node process that holds the model, so unloading it hands all of its
// memory back, a crash never takes the plugin down, and it can run at its own CPU priority.
// It's a string because the plugin's server code ships as one bundle; engine.ts writes it to disk.
//
// Protocol, one JSON object per line. In: {"id":1,"pcm":"<base64 16 kHz PCM16>"}.
// Out: {"ready":true,"loadMs":n} once, then {"id":1,"text":"...","lang":"xx"} (lang: Whisper's, when it says) or {"id":1,"error":"..."}.
// {"fatal":"..."} when the model can't load. DICTATION_WORKER_CONFIG carries the model (JSON), and its helper when the
// language choice has one (config.helper: a second model the worker holds too; see routeToHelper).
export const WORKER_SOURCE = String.raw`"use strict";
const readline = require("node:readline");
const config = JSON.parse(process.env.DICTATION_WORKER_CONFIG || "{}");
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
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
function byteTokensFile(source, modelFolder) {
  const fs = require("node:fs");
  const path = require("node:path");
  const dataDir = path.resolve(config.dataDir);
  const modelDir = path.resolve(modelFolder);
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
// Whisper sometimes gets stuck repeating a phrase until its token cap ("תודה רבה. תודה רבה. …"), most often when the
// language is forced and the speech is in another one. A phrase of up to 8 words repeated 4+ times in a row is kept
// once, and a cut-off copy at the very end is dropped; speech that repeats a few times ("no, no, no") stays.
function dropRepeatLoops(text) {
  const lead = text.match(/^\s*/)[0];
  const words = text.trim().split(/\s+/);
  const same = (a, b, n) => { for (let j = 0; j < n; j++) if (words[a + j] !== words[b + j]) return false; return true; };
  const out = [];
  for (let i = 0; i < words.length;) {
    let skip = 0;
    for (let n = 1; n <= 8 && !skip; n++) {
      let k = 1;
      while (i + (k + 1) * n <= words.length && same(i, i + k * n, n)) k++;
      if (k < 4) continue;
      out.push(...words.slice(i, i + n));
      skip = k * n;
      // A loop cut off by the token cap ends in part of the phrase ("… תודה רבה. תודה"): that goes too.
      const rest = words.length - (i + skip);
      if (rest > 0 && rest <= n && words.slice(i + skip).every((word, j) => (j === rest - 1 ? words[i + j].startsWith(word) : word === words[i + j]))) skip += rest;
    }
    if (skip) i += skip; else out.push(words[i++]);
  }
  return out.length === words.length ? text : lead + out.join(" ");
}
// Whisper fills silence with standalone dots ("The end. … … …"), and every Whisper part ends in silence (padForWhisper).
// Dots on their own at the very end are dropped; dots attached to a word ("I don't know…") or inside the text stay.
function dropTrailingDots(text) {
  return text.replace(/(?:^|\s)(?:…|\.{3,})[….]*(?:\s+(?:…|\.{3,})[….]*)*\s*$/u, "");
}
// Hebrew + English (12-15 benchmark, FLEURS + mixed clips): Whisper decodes every part first. A part whose text has no
// Latin word (two or more letters) is decoded again by the helper, a Hebrew-only model, and the helper's text is used.
// "No Latin word" rather than "is Hebrew": Whisper sometimes writes Hebrew speech as Arabic, and any English word in
// Whisper's text keeps Whisper's text, so English is never handed to a Hebrew-only model. Text with no letters at all
// (digits, nothing) stays Whisper's.
function routeToHelper(text) {
  return /\p{L}/u.test(text) && !/[A-Za-z]{2,}/.test(text);
}
// Allowed languages (the person's list, config.allowed): every Whisper part comes back in one of them. Whisper detects
// first; a part heard as one of them keeps that decode (one pass, as without a list). A part heard as anything else
// (12-18: a Hebrew note's local fallback came back in Japanese) is decoded again with each listed language forced
// (setConfig, no reload), and the best decode wins (pickAllowed). Sherpa gives no language scores, so "best" is read
// from the decodes: Whisper forced into a language that isn't the speech's runs to its token cap repeating itself
// (measured on Whisper Base's sample clip forced to five other languages: all five did, the right one didn't), so a
// decode that stopped on its own scores over one that hit the cap, then the share of its letters in the language's
// own script (Intl.Locale, any language), then the share of distinct words. A tie keeps the person's order.
const SCRIPT_SETS = { Jpan: ["Hira", "Kana", "Hani"], Kore: ["Hang", "Hani"], Hans: ["Hani"], Hant: ["Hani"] };
function scriptShare(text, lang) {
  try {
    const script = new Intl.Locale(lang).maximize().script;
    if (!script) return 0;
    const own = new RegExp("[" + (SCRIPT_SETS[script] || [script]).map((name) => "\\p{Script=" + name + "}").join("") + "]", "u");
    const letters = text.match(/\p{L}/gu) || [];
    return letters.length ? letters.filter((letter) => own.test(letter)).length / letters.length : 0;
  } catch { return 0; }
}
function decodeScore(decode, lang, samples) {
  const cap = Math.floor((samples / 16000) * 6);
  const capped = decode.tokens > 0 && decode.tokens >= cap - 1;
  const words = decode.raw.trim().split(/\s+/).filter(Boolean);
  const distinct = words.length ? new Set(words).size / words.length : 0;
  return (capped ? 0 : 2) + scriptShare(decode.raw, lang) + distinct;
}
function pickAllowed(allowed, decodeIn, samples) {
  const detected = decodeIn("");
  if (allowed.includes(detected.lang)) return detected;
  let best = null;
  for (const lang of allowed) {
    const decode = decodeIn(lang);
    const score = decodeScore(decode, lang, samples);
    if (!best || score > best.score) best = { ...decode, lang, score };
  }
  return best;
}
// Streaming zipformers get this much silence after the part so the last word is flushed (1.5 s measured better than
// 0.66 s on FLEURS he: 16.1% vs 16.6% WER).
const ONLINE_TAIL_SAMPLES = Math.round(16000 * 1.5);
function load(sherpa, spec) {
  const file = (name) => require("node:path").join(spec.dir, name);
  const f = spec.files;
  const whisper = spec.family === "whisper";
  const modelConfig = { tokens: whisper ? byteTokensFile(file(f.tokens), spec.dir) : file(f.tokens), numThreads: config.threads || 4, provider: "cpu", debug: 0 };
  const transducer = () => ({ encoder: file(f.encoder), decoder: file(f.decoder), joiner: file(f.joiner) });
  const featConfig = { sampleRate: 16000, featureDim: 80 };
  if (spec.family === "online_transducer") {
    // A streaming zipformer: each part is fed as a whole, then flushed with silence.
    modelConfig.transducer = transducer();
    const recognizer = new sherpa.OnlineRecognizer({ featConfig, modelConfig, decodingMethod: "greedy_search" });
    return (samples) => {
      const stream = recognizer.createStream();
      stream.acceptWaveform({ sampleRate: 16000, samples });
      stream.acceptWaveform({ sampleRate: 16000, samples: new Float32Array(ONLINE_TAIL_SAMPLES) });
      stream.inputFinished();
      while (recognizer.isReady(stream)) recognizer.decode(stream);
      return { text: resultText(recognizer.getResult(stream)) };
    };
  }
  if (whisper) modelConfig.whisper = { encoder: file(f.encoder), decoder: file(f.decoder), language: spec.language || "", task: "transcribe", tailPaddings: WHISPER_TAIL_FRAMES };
  else if (spec.family === "nemo_transducer") { modelConfig.transducer = transducer(); modelConfig.modelType = "nemo_transducer"; }
  else if (spec.family === "transducer") modelConfig.transducer = transducer();
  else if (spec.family === "sense_voice") modelConfig.senseVoice = { model: file(f.model), language: spec.language || "", useInverseTextNormalization: 1 };
  else if (spec.family === "dolphin") modelConfig.dolphin = { model: file(f.model) };
  else if (spec.family === "nemo_ctc") modelConfig.nemoCtc = { model: file(f.model) };
  else throw new Error("unknown model family " + spec.family);
  const allowed = whisper && Array.isArray(spec.allowed) ? spec.allowed : [];
  // A forced language from the list stays forced; one list language is forced; else detect within the list.
  const restrict = allowed.length > 0 && !(spec.language && allowed.includes(spec.language));
  if (whisper && restrict) modelConfig.whisper.language = allowed.length === 1 ? allowed[0] : "";
  const recognizerConfig = { featConfig, modelConfig, decodingMethod: "greedy_search" };
  const recognizer = new sherpa.OfflineRecognizer(recognizerConfig);
  if (!whisper) {
    return (samples) => {
      const stream = recognizer.createStream();
      stream.acceptWaveform({ sampleRate: 16000, samples });
      recognizer.decode(stream);
      return { text: resultText(recognizer.getResult(stream)) };
    };
  }
  let current = modelConfig.whisper.language;
  const decodeIn = (padded) => (language) => {
    if (language !== current) {
      recognizer.setConfig({ ...recognizerConfig, modelConfig: { ...modelConfig, whisper: { ...modelConfig.whisper, language } } });
      current = language;
    }
    const stream = recognizer.createStream();
    stream.acceptWaveform({ sampleRate: 16000, samples: padded });
    recognizer.decode(stream);
    const result = recognizer.getResult(stream);
    return { raw: textFromByteTokens(resultText(result)), lang: (result && result.lang) || language, tokens: (result && result.tokens || []).length };
  };
  // Without setConfig (an older sherpa) the list's first language stays forced: still inside the list.
  const canSwitch = typeof recognizer.setConfig === "function";
  if (restrict && allowed.length > 1 && !canSwitch) {
    recognizer.free && recognizer.free();
    modelConfig.whisper.language = allowed[0];
    return load(sherpa, { ...spec, language: allowed[0], allowed: [allowed[0]] });
  }
  return (samples) => {
    const padded = padForWhisper(samples);
    const decode = restrict && allowed.length > 1 ? pickAllowed(allowed, decodeIn(padded), padded.length) : decodeIn(padded)(current);
    return { text: dropTrailingDots(dropRepeatLoops(decode.raw)), lang: decode.lang };
  };
}
function resultText(result) {
  return typeof result === "string" ? result : (result && result.text) || "";
}
let decodeMain;
let decodeHelper = null;
try {
  const started = Date.now();
  const sherpa = require(config.sherpa);
  decodeMain = load(sherpa, config);
  if (config.helper) decodeHelper = load(sherpa, { ...config.helper, language: "", allowed: [] });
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
    const main = decodeMain(samples);
    if (decodeHelper && routeToHelper(main.text)) send({ id: job.id, text: decodeHelper(samples).text, by: config.helper.id });
    else send({ id: job.id, text: main.text, ...(main.lang ? { lang: main.lang } : {}) });
  } catch (error) {
    send({ id: job.id, error: String(error && error.message || error) });
  }
});
lines.on("close", () => process.exit(0));
`;
