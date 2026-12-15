import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { createWorkerEngine, type EngineTarget } from "../server/dictation-core/engine.ts";
import { findSherpa, resolveModel, whisperLanguage } from "../server/dictation-core/model.ts";

// A stand-in worker with the real protocol: answers with the byte count; a first byte of 255 crashes it.
const FAKE = String.raw`
const rl = require("node:readline").createInterface({ input: process.stdin });
if (process.env.DICTATION_WORKER_CONFIG.includes("broken-model")) { process.stdout.write(JSON.stringify({ fatal: "bad model file" }) + "\n"); process.exit(1); }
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

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "dictation-engine-"));
  script = join(dir, "fake-worker.cjs");
  await writeFile(script, FAKE);
});
after(async () => { await rm(dir, { recursive: true, force: true }); });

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
    await assert.rejects(engine.transcribe(new Uint8Array(1)), /didn't load: bad model file/);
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

// Runs only where Paseo and its Whisper Turbo model are installed (the developer's machine, not CI).
const home = join(homedir(), ".paseo");
const real = resolveModel({ home, env: {}, config: { features: { dictation: { stt: { provider: "local", model: "whisper-turbo" } } } } });
const sherpa = findSherpa({ entry: join(homedir(), ".local/lib/node_modules/@getpaseo/cli/node_modules/@getpaseo/server/dist/server/server/plugins/plugin-process.js") });
const sample = real.spec ? join(real.spec.dir, "test_wavs", "0.wav") : "";
describe("real engine", { skip: !real.spec || !sherpa || !existsSync(sample) ? "Paseo's Whisper Turbo isn't installed here" : false }, () => {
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
