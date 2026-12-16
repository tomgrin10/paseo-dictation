import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileSetup } from "./hooks.ts";
import { createWorkerEngine, type EngineTarget } from "../server/dictation-core/engine.ts";
import { findSherpa, resolveModel, whisperLanguage } from "../server/dictation-core/model.ts";

// A stand-in worker with the real protocol: answers with the byte count; a first byte of 255 crashes it.
const FAKE = String.raw`
const rl = require("node:readline").createInterface({ input: process.stdin });
if (process.env.DICTATION_WORKER_CONFIG.includes("broken-model")) { process.stdout.write(JSON.stringify({ fatal: "bad model file\nRequire stack:\n- /home/user/.paseo/dictation/engine-worker.cjs" }) + "\n"); process.exit(1); }
process.stdout.write(JSON.stringify({ ready: true, loadMs: 3 }) + "\n");
rl.on("line", (line) => {
  const job = JSON.parse(line);
  const bytes = Buffer.from(job.pcm, "base64");
  if (bytes[0] === 255) process.exit(7);
  process.stdout.write(JSON.stringify({ id: job.id, text: "bytes " + bytes.length }) + "\n");
});
rl.on("close", () => process.exit(0));
`;

let dir: string;
let script: string;
const spec = (dirName = "m") => ({ id: "whisper-base", label: "Whisper Base", family: "whisper" as const, dir: dirName, files: { tokens: "t" } });
const target = (overrides: Partial<EngineTarget> = {}): EngineTarget => ({ spec: spec(), language: "", sherpa: "/nowhere", ...overrides });

fileSetup(async () => {
  dir = await mkdtemp(join(tmpdir(), "dictation-engine-"));
  script = join(dir, "fake-worker.cjs");
  await writeFile(script, FAKE);
}, async () => { await rm(dir, { recursive: true, force: true }); });

describe("worker engine", () => {
  test("loads once and answers jobs in order", async () => {
    const engine = createWorkerEngine({ dir, target: () => target(), script });
    assert.deepEqual(await Promise.all([engine.transcribe(new Uint8Array(4)), engine.transcribe(new Uint8Array(6))]), ["bytes 4", "bytes 6"]);
    const status = await engine.status();
    assert.equal(status.state, "ready");
    assert.ok(status.pid);
    engine.unload();
  });

  test("a crash fails the job in flight, and the next job starts a new worker", async () => {
    const engine = createWorkerEngine({ dir, target: () => target(), script });
    await engine.transcribe(new Uint8Array(2));
    const first = (await engine.status()).pid;
    await assert.rejects(engine.transcribe(new Uint8Array([255])), /stopped/);
    assert.equal(await engine.transcribe(new Uint8Array(3)), "bytes 3");
    assert.notEqual((await engine.status()).pid, first);
    engine.unload();
  });

  test("unloads after the idle time, unless busy", async () => {
    let busy = true;
    const engine = createWorkerEngine({ dir, target: () => target(), script, idleMs: 30, busy: () => busy });
    await engine.transcribe(new Uint8Array(1));
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal((await engine.status()).state, "ready", "stays while busy");
    busy = false;
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal((await engine.status()).state, "unloaded");
    assert.equal((await engine.status()).pid, null);
  });

  test("a model that won't load says so", async () => {
    const engine = createWorkerEngine({ dir, target: () => target({ spec: { ...spec(), id: "broken-model" } }), script });
    await assert.rejects(engine.transcribe(new Uint8Array(1)), (error: Error) => error.message === "The speech model didn't load: bad model file");
    assert.match((await engine.status()).problem ?? "", /bad model file/);
  });

  test("no model: the plain-words problem, no worker", async () => {
    const engine = createWorkerEngine({ dir, target: () => target({ spec: null, problem: "No local speech model is downloaded." }), script });
    await assert.rejects(engine.transcribe(new Uint8Array(1)), /No local speech model/);
    assert.equal((await engine.status()).pid, null);
  });

  test("the real worker script is written next to the data", async () => {
    const engine = createWorkerEngine({ dir, target: () => target({ sherpa: null }) });
    await assert.rejects(engine.transcribe(new Uint8Array(1)), /sherpa-onnx-node/);
  });
});

// A stand-in that names its model, answers slowly when asked, and logs when it starts and stops.
const NAMED = String.raw`
const fs = require("node:fs");
const config = JSON.parse(process.env.DICTATION_WORKER_CONFIG);
const log = (line) => fs.appendFileSync(process.env.SWITCH_LOG, line + "\n");
log("start " + config.id);
// However it ends (stdin closed or SIGTERM), the log says so before the process is gone.
process.on("exit", () => log("exit " + config.id));
process.on("SIGTERM", () => process.exit(0));
process.stdout.write(JSON.stringify({ ready: true, loadMs: 1 }) + "\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const job = JSON.parse(line);
  const bytes = Buffer.from(job.pcm, "base64");
  setTimeout(() => process.stdout.write(JSON.stringify({ id: job.id, text: config.id + "/" + config.language + " " + bytes.length }) + "\n"), bytes[0] === 9 ? 150 : 0);
});
`;

describe("switching models", () => {
  test("a part in flight finishes on the old model, which exits before the new one loads; later parts use the new one", async () => {
    const named = join(dir, "named-worker.cjs");
    const logFile = join(dir, "switch.log");
    await writeFile(named, NAMED);
    process.env.SWITCH_LOG = logFile;
    let current = target({ spec: { ...spec(), id: "model-a" }, language: "en" });
    const engine = createWorkerEngine({ dir, target: () => current, script: named });
    try {
      await engine.warm();
      const slow = engine.transcribe(new Uint8Array([9, 0, 0]));
      await new Promise((resolve) => setTimeout(resolve, 40));
      current = target({ spec: { ...spec(), id: "model-b" }, language: "he" });
      const next = engine.transcribe(new Uint8Array(5));
      assert.equal(await slow, "model-a/en 3", "the part already sent finishes on the old model");
      assert.equal(await next, "model-b/he 5", "the next part runs on the new model and language");
      assert.deepEqual((await readFile(logFile, "utf8")).trim().split("\n"), ["start model-a", "exit model-a", "start model-b"], "never two models in memory");
    } finally {
      engine.unload();
      delete process.env.SWITCH_LOG;
    }
  });

  test("a language change alone switches too; the same choice keeps the loaded worker", async () => {
    let current = target({ language: "en" });
    const engine = createWorkerEngine({ dir, target: () => current, script });
    try {
      await engine.transcribe(new Uint8Array(1));
      const first = (await engine.status()).pid;
      await engine.transcribe(new Uint8Array(1));
      assert.equal((await engine.status()).pid, first, "nothing changed: same worker");
      current = target({ language: "he" });
      await engine.warm();
      assert.notEqual((await engine.status()).pid, first, "a new language reloads");
    } finally {
      engine.unload();
    }
  });
});

// A stand-in for sherpa-onnx-node with its Whisper token cap: sherpa's greedy decoder stops after 6 tokens per second
// of audio (sherpa-onnx v1.12.28, csrc/offline-whisper-greedy-search-decoder.cc:193). Hebrew runs 7 to 10 tokens a
// second in Whisper's tokenizer, so a dense Hebrew part was cut off mid-word. Each nonzero sample here stands for
// speech; the clip "says" 12 tokens a second of it. Padding must be silence after the speech.
const FAKE_SHERPA = String.raw`
class OfflineRecognizer {
  constructor(config) {
    this.config = config;
    const first = require("node:fs").readFileSync(config.modelConfig.tokens, "utf8").split(" ")[0];
    this.token = Buffer.from(first, "base64").toString("utf8");
  }
  createStream() { const stream = { samples: new Float32Array(0), acceptWaveform(w) { this.samples = w.samples; } }; return stream; }
  decode(stream) { this.last = stream.samples; }
  getResult() {
    const samples = this.last;
    let speech = 0;
    while (speech < samples.length && samples[speech] !== 0) speech++;
    for (let i = speech; i < samples.length; i++) if (samples[i] !== 0) return { text: "padding isn't silence" };
    if (samples.length > 16000 * 30) return { text: "over 30 s" };
    const spoken = Math.round((speech / 16000) * 12);
    const whisper = this.config.modelConfig.whisper;
    // The encoder sees the audio plus tailPaddings zero frames (1000 when unset), at most 3000; padding must not add to that.
    const encoderFrames = (n, tail) => Math.min(n / 160 + (tail > 0 ? tail : 1000), 3000);
    if (whisper && encoderFrames(samples.length, whisper.tailPaddings) > encoderFrames(speech, 0) + 50) return { text: "slower encoder" };
    const cap = whisper ? Math.floor((samples.length / 16000) * 6) : Infinity;
    return { text: this.token.repeat(Math.min(spoken, cap)) };
  }
}
module.exports = { OfflineRecognizer };
`;

describe("whisper token cap", () => {
  const part = (seconds: number) => {
    const pcm = new Int16Array(16000 * seconds).fill(1000);
    return new Uint8Array(pcm.buffer);
  };
  for (const seconds of [1, 5, 10]) {
    test(`a dense ${seconds} s Hebrew part comes back whole`, async () => {
      const fake = join(dir, "fake-sherpa.cjs");
      await writeFile(fake, FAKE_SHERPA);
      const modelDir = join(dir, "cap-model");
      await mkdir(modelDir, { recursive: true });
      await writeFile(join(modelDir, "tokens.txt"), `${Buffer.from("א").toString("base64")} 0\n`);
      const whisperSpec = { id: "whisper-turbo", label: "Whisper Turbo", family: "whisper" as const, dir: modelDir, files: { encoder: "e", decoder: "d", tokens: "tokens.txt" } };
      const engine = createWorkerEngine({ dir, target: () => ({ spec: whisperSpec, language: "he", sherpa: fake }) });
      try {
        const text = await engine.transcribe(part(seconds));
        assert.equal(text.length, seconds * 12, "every token the part holds");
      } finally {
        engine.unload();
      }
    });
  }
});

// A stand-in for sherpa-onnx-node's Whisper text: sherpa joins the tokens' bytes, but first strips each token's invalid
// UTF-8 on its own (sherpa-onnx v1.12.28, csrc/offline-recognizer-impl.cc:863, called per token from
// offline-recognizer-whisper-impl.h:175). Whisper's byte-level tokens split Hebrew letters: " מבין" is
// [" \xd7\x9e\xd7", "\x91", "\xd7\x99\xd7\x9f"], so the "ב" was lost and the text read " מין".
const FAKE_SHERPA_TOKENS = String.raw`
const fs = require("node:fs");
class OfflineRecognizer {
  constructor(config) { this.tokens = fs.readFileSync(config.modelConfig.tokens, "utf8").split("\n").filter(Boolean).map((line) => Buffer.from(line.split(" ")[0], "base64")); }
  createStream() { return { acceptWaveform() {} }; }
  decode() {}
  getResult() { return { text: this.tokens.map((bytes) => bytes.toString("utf8").replace(/\uFFFD/g, "")).join("") }; }
}
module.exports = { OfflineRecognizer };
`;

describe("whisper tokens that split a letter", () => {
  test("a Hebrew letter split across tokens comes back", async () => {
    const modelDir = join(dir, "split-model");
    await mkdir(modelDir, { recursive: true });
    const pieces = [Buffer.from([0x20, 0xd7, 0x9e, 0xd7]), Buffer.from([0x91]), Buffer.from([0xd7, 0x99, 0xd7, 0x9f])];
    await writeFile(join(modelDir, "tokens.txt"), pieces.map((bytes, id) => `${bytes.toString("base64")} ${id}`).join("\n") + "\n");
    const fake = join(dir, "fake-sherpa-tokens.cjs");
    await writeFile(fake, FAKE_SHERPA_TOKENS);
    const whisperSpec = { id: "whisper-turbo", label: "Whisper Turbo", family: "whisper" as const, dir: modelDir, files: { encoder: "e", decoder: "d", tokens: "tokens.txt" } };
    const engine = createWorkerEngine({ dir, target: () => ({ spec: whisperSpec, language: "he", sherpa: fake }) });
    try {
      assert.equal(await engine.transcribe(new Uint8Array(3200)), " מבין");
    } finally {
      engine.unload();
    }
  });

  test("the tokens copy lives in the plugin's data dir, keyed by the model's tokens, never in the model's folder", async () => {
    const modelDir = join(dir, "split-model-2");
    const dataDir = join(dir, "data");
    await mkdir(modelDir, { recursive: true });
    const tokens = (extra: string) => writeFile(join(modelDir, "tokens.txt"), `${Buffer.from(" מבין").toString("base64")} 0\n${Buffer.from(extra).toString("base64")} 1\n`);
    const fake = join(dir, "fake-sherpa-tokens.cjs");
    await writeFile(fake, FAKE_SHERPA_TOKENS);
    const whisperSpec = { id: "whisper-turbo", label: "Whisper Turbo", family: "whisper" as const, dir: modelDir, files: { encoder: "e", decoder: "d", tokens: "tokens.txt" } };
    const copies = async () => (await readdir(dataDir)).filter((name) => name.startsWith("whisper-byte-tokens-"));
    const run = async () => {
      const engine = createWorkerEngine({ dir: dataDir, target: () => ({ spec: whisperSpec, language: "he", sherpa: fake }) });
      try { return await engine.transcribe(new Uint8Array(3200)); } finally { engine.unload(); }
    };
    await tokens("a");
    await run();
    const first = await copies();
    assert.equal(first.length, 1);
    await tokens("b");
    await run();
    const second = await copies();
    assert.equal(second.length, 1, "the old copy is removed");
    assert.notEqual(second[0], first[0], "a changed model gets a new copy");
    assert.deepEqual((await readdir(modelDir)).sort(), ["tokens.txt"], "nothing written next to the model");
    const inModel = createWorkerEngine({ dir: modelDir, target: () => ({ spec: whisperSpec, language: "he", sherpa: fake }) });
    await assert.rejects(inModel.transcribe(new Uint8Array(3200)), /model's folder/);
    inModel.unload();
  });
});

// Stand-ins for Hebrew + English routing: "Whisper" answers by part length (as sherpa would with the worker's byte
// tokens), the streaming "helper" always answers HELPER_TEXT.
const HELPER_TEXT = "עברית מהמודל העברי";
const ROUTING_SHERPA = String.raw`
const WHISPER_SAYS = {
  1000: "שלום לכולם",
  2000: "مرحبا بالعالم",
  3000: "Hello everyone",
  4000: "תפתח pull request חדש",
  5000: "123",
  6000: "",
};
const asByteTokens = (text) => Array.from(Buffer.from(text, "utf8"), (b) => String.fromCodePoint(0xe000 + b)).join("");
class OfflineRecognizer {
  createStream() { const stream = { n: 0, acceptWaveform(w) { if (!stream.n) stream.n = w.samples.length; } }; return stream; }
  decode(stream) { this.n = stream.n - 16000 * 10; } // the worker adds 10 s of silence to every Whisper part
  getResult() { return { text: asByteTokens(WHISPER_SAYS[this.n] ?? "?") }; }
}
class OnlineRecognizer {
  createStream() { return { acceptWaveform() {}, inputFinished() {} }; }
  isReady() { return false; }
  decode() {}
  getResult() { return { text: ${JSON.stringify(HELPER_TEXT)} }; }
}
module.exports = { OfflineRecognizer, OnlineRecognizer };
`.replace("${JSON.stringify(HELPER_TEXT)}", JSON.stringify(HELPER_TEXT));
// Whisper fills silence with standalone dots ("The end. … … …"), and every Whisper part ends in silence: the worker
// pads it (see "whisper token cap"). Seen on a phone render of the sample clip.
describe("whisper dots over silence", () => {
  async function whisperSays(text: string) {
    const modelDir = join(dir, "dots-model");
    await mkdir(modelDir, { recursive: true });
    await writeFile(join(modelDir, "tokens.txt"), `${Buffer.from(text).toString("base64")} 0\n`);
    const fake = join(dir, "fake-sherpa-tokens.cjs");
    await writeFile(fake, FAKE_SHERPA_TOKENS);
    const whisperSpec = { id: "whisper-turbo", label: "Whisper Turbo", family: "whisper" as const, dir: modelDir, files: { encoder: "e", decoder: "d", tokens: "tokens.txt" } };
    const engine = createWorkerEngine({ dir: join(dir, "dots-data"), target: () => ({ spec: whisperSpec, language: "", sherpa: fake }) });
    try { return await engine.transcribe(new Uint8Array(3200)); } finally { engine.unload(); }
  }

  test("standalone dots at the end are dropped", async () => {
    assert.equal(await whisperSays(" The end. … … …"), " The end.");
    assert.equal(await whisperSays(" סוף. ... ..."), " סוף.");
    assert.equal(await whisperSays(" … …"), "");
  });

  test("dots the speaker meant stay: attached to a word, or inside the text", async () => {
    assert.equal(await whisperSays(" Well… I don't know…"), " Well… I don't know…");
    assert.equal(await whisperSays(" Wait... what"), " Wait... what");
    assert.equal(await whisperSays(" one … two"), " one … two");
    assert.equal(await whisperSays(" Wait... …"), " Wait...");
  });
});

// Whisper sometimes gets stuck repeating a phrase until its token cap: 19 of 100 FLEURS parts with the language forced
// to Hebrew (mostly English speech), 1 of 260 on auto. Seen in a render as "תודה רבה" over and over. A loop runs 7+
// times; no reference text repeated a phrase even twice.
describe("whisper repeat loops", () => {
  async function whisperSays(text: string) {
    const modelDir = join(dir, "loop-model");
    await mkdir(modelDir, { recursive: true });
    await writeFile(join(modelDir, "tokens.txt"), `${Buffer.from(text).toString("base64")} 0\n`);
    const fake = join(dir, "fake-sherpa-tokens.cjs");
    await writeFile(fake, FAKE_SHERPA_TOKENS);
    const whisperSpec = { id: "whisper-turbo", label: "Whisper Turbo", family: "whisper" as const, dir: modelDir, files: { encoder: "e", decoder: "d", tokens: "tokens.txt" } };
    const engine = createWorkerEngine({ dir: join(dir, "loop-data"), target: () => ({ spec: whisperSpec, language: "he", sherpa: fake }) });
    try { return await engine.transcribe(new Uint8Array(3200)); } finally { engine.unload(); }
  }

  test("a phrase repeated 4 or more times in a row is kept once", async () => {
    assert.equal(await whisperSays(" שלום. תודה רבה. תודה רבה. תודה רבה. תודה רבה. תודה רבה. תודה רבה."), " שלום. תודה רבה.");
    assert.equal(await whisperSays(" the day, the day, the day, the day, the day, and then"), " the day, and then");
    assert.equal(await whisperSays(" go go go go go go go go"), " go");
    assert.equal(await whisperSays(" הפהבי שבווי. הפהבי שבווי. הפהבי שבווי. הפהבי שבווי. הפהבי שב"), " הפהבי שבווי.", "a copy cut off by the token cap goes too");
  });

  test("speech that repeats a few times stays", async () => {
    assert.equal(await whisperSays(" no, no, no, I said no"), " no, no, no, I said no");
    assert.equal(await whisperSays(" very very very good"), " very very very good");
  });
});

describe("model choice", () => {
  const home = "/home/user/.paseo";
  const all = () => true;
  test("Paseo's dictation model, from the folder Paseo downloads to", () => {
    const resolved = resolveModel({ home, env: {}, exists: all, config: { features: { dictation: { stt: { provider: "local", model: "whisper-turbo", language: "english, hebrew" } } } } });
    assert.equal(resolved.spec?.id, "whisper-turbo");
    assert.equal(resolved.spec?.dir, "/home/user/.paseo/models/local-speech/sherpa-onnx-whisper-turbo");
    assert.equal(resolved.language, "", "two languages: Whisper detects");
  });

  test("a model that isn't downloaded is a plain-words problem", () => {
    const resolved = resolveModel({ home, env: {}, exists: () => false, config: { features: { dictation: { stt: { provider: "local", model: "whisper-turbo" } } } } });
    assert.equal(resolved.spec, null);
    assert.match(resolved.problem!, /isn't downloaded yet/);
  });

  test("no setting: the first downloaded model", () => {
    const resolved = resolveModel({ home, env: {}, config: {}, exists: (path) => path.includes("parakeet-tdt-0.6b-v2") });
    assert.equal(resolved.spec?.id, "parakeet-tdt-0.6b-v2-int8");
  });

  test("a cloud provider setting never sends audio anywhere: local model or a problem", () => {
    const resolved = resolveModel({ home, env: {}, exists: () => false, config: { features: { dictation: { stt: { provider: "openai", model: "whisper-1" } } } } });
    assert.equal(resolved.spec, null);
    assert.match(resolved.problem!, /No local speech model/);
  });

  test("a streaming model runs through the same worker script", async () => {
    const { WORKER_SOURCE } = await import("../server/dictation-core/worker-source.ts");
    assert.match(WORKER_SOURCE, /OnlineRecognizer/);
    assert.match(WORKER_SOURCE, /inputFinished/);
  });

  test("languages", () => {
    assert.equal(whisperLanguage("hebrew"), "he");
    assert.equal(whisperLanguage("English"), "en");
    assert.equal(whisperLanguage("en"), "en");
    assert.equal(whisperLanguage("english, hebrew"), "");
    assert.equal(whisperLanguage(undefined), "");
  });
});

describe("Hebrew + English routing", () => {
  const part = (samples: number) => new Uint8Array(new Int16Array(samples).fill(500).buffer);
  async function setup(withHelper: boolean) {
    const whisperDir = join(dir, "routing-whisper");
    const helperDir = join(dir, "routing-helper");
    await mkdir(whisperDir, { recursive: true });
    await mkdir(helperDir, { recursive: true });
    await writeFile(join(whisperDir, "tokens.txt"), `${Buffer.from("a").toString("base64")} 0\n`);
    await writeFile(join(helperDir, "tokens.txt"), "a 0\n");
    const fake = join(dir, "routing-sherpa.cjs");
    await writeFile(fake, ROUTING_SHERPA);
    const spec = { id: "whisper-turbo", label: "Whisper Turbo", family: "whisper" as const, dir: whisperDir, files: { encoder: "e", decoder: "d", tokens: "tokens.txt" } };
    const helper = { id: "ivrit-zipformer-he", label: "Hebrew (ivrit.ai)", family: "online_transducer" as const, dir: helperDir, files: { encoder: "e", decoder: "d", joiner: "j", tokens: "tokens.txt" }, route: "non-latin" };
    return createWorkerEngine({ dir: join(dir, "routing-data"), target: () => ({ spec, language: "", sherpa: fake, helper: withHelper ? helper : null }) });
  }
  test("a part Whisper heard as Hebrew is decoded by the Hebrew model", async () => {
    const engine = await setup(true);
    try { assert.equal(await engine.transcribe(part(1000)), HELPER_TEXT); } finally { engine.unload(); }
  });
  test("Hebrew that Whisper wrote as Arabic still goes to the Hebrew model", async () => {
    const engine = await setup(true);
    try { assert.equal(await engine.transcribe(part(2000)), HELPER_TEXT); } finally { engine.unload(); }
  });
  test("English stays Whisper's", async () => {
    const engine = await setup(true);
    try { assert.equal(await engine.transcribe(part(3000)), "Hello everyone"); } finally { engine.unload(); }
  });
  test("an English word inside Hebrew keeps Whisper's text, so the English isn't lost", async () => {
    const engine = await setup(true);
    try { assert.equal(await engine.transcribe(part(4000)), "תפתח pull request חדש"); } finally { engine.unload(); }
  });
  test("no letters (digits, or nothing) stays Whisper's", async () => {
    const engine = await setup(true);
    try {
      assert.equal(await engine.transcribe(part(5000)), "123");
      assert.equal(await engine.transcribe(part(6000)), "");
    } finally { engine.unload(); }
  });
  test("without the helper downloaded, Whisper's text is used as is", async () => {
    const engine = await setup(false);
    try { assert.equal(await engine.transcribe(part(1000)), "שלום לכולם"); } finally { engine.unload(); }
  });
});

// Runs only where Paseo and its Whisper Turbo model are installed (the developer's machine, not CI).
const home = join(homedir(), ".paseo");
const real = resolveModel({ home, env: {}, config: { features: { dictation: { stt: { provider: "local", model: "whisper-turbo" } } } } });
const sherpa = findSherpa({ entry: join(homedir(), ".local/lib/node_modules/@getpaseo/cli/node_modules/@getpaseo/server/dist/server/server/plugins/plugin-process.js") });
const sample = real.spec ? join(real.spec.dir, "test_wavs", "0.wav") : "";
// Loading Whisper Turbo for real can take minutes on a cold machine: more than the runner's 120 s per test.
describe("real engine", { timeout: 600_000, skip: !real.spec || !sherpa || !existsSync(sample) ? "Paseo's Whisper Turbo isn't installed here" : false }, () => {
  test("transcribes a sample clip that ships with the model", async () => {
    const engine = createWorkerEngine({ dir, target: () => ({ spec: real.spec, language: "en", sherpa }) });
    const wav = await readFile(sample);
    const pcm = new Uint8Array(wav.subarray(44));
    const text = await engine.transcribe(pcm);
    assert.match(text.toLowerCase(), /yellow lamps/);
    const status = await engine.status();
    assert.ok(status.rssBytes && status.rssBytes > 100 * 1024 * 1024, "the model lives in the worker");
    engine.unload();
  });
});
