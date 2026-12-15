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
try {
  const started = Date.now();
  const sherpa = require(config.sherpa);
  const file = (name) => require("node:path").join(config.dir, name);
  const f = config.files;
  const modelConfig = { tokens: file(f.tokens), numThreads: config.threads || 4, provider: "cpu", debug: 0 };
  if (config.family === "whisper") modelConfig.whisper = { encoder: file(f.encoder), decoder: file(f.decoder), language: config.language || "", task: "transcribe" };
  else if (config.family === "transducer") { modelConfig.transducer = { encoder: file(f.encoder), decoder: file(f.decoder), joiner: file(f.joiner) }; modelConfig.modelType = "nemo_transducer"; }
  else if (config.family === "sense_voice") modelConfig.senseVoice = { model: file(f.model), language: "", useInverseTextNormalization: 1 };
  recognizer = new sherpa.OfflineRecognizer({ featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig, decodingMethod: "greedy_search" });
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
    stream.acceptWaveform({ sampleRate: 16000, samples });
    recognizer.decode(stream);
    const result = recognizer.getResult(stream);
    send({ id: job.id, text: typeof result === "string" ? result : (result && result.text) || "" });
  } catch (error) {
    send({ id: job.id, error: String(error && error.message || error) });
  }
});
lines.on("close", () => process.exit(0));
`;
