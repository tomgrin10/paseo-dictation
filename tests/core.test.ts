import { strict as assert } from "node:assert";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { createDictationCore, type DictationCore, type DictationEvent, type Engine } from "../server/dictation-core/index.ts";

const DAY = 24 * 3_600_000;
const pcm = (n: number, fill = 1) => new Uint8Array(n).fill(fill);
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
async function until(check: () => boolean | Promise<boolean>, label = "condition") {
  for (let i = 0; i < 2000; i++) { if (await check()) return; await tick(); }
  throw new Error(`timed out waiting for ${label}`);
}
/**
 * Every event for a recording, and a promise for the first one in `state`. Subscribe before acting. The state
 * changes before its event goes out (the event waits for meta.json to be saved), so a test that reads events waits
 * on the event itself, never on `core.get()` (AGENTS.md "Events trail the state").
 */
function watch(core: DictationCore, id: string, state: DictationEvent["state"]) {
  const events: DictationEvent[] = [];
  let reached!: () => void;
  const arrived = new Promise<void>((resolve) => { reached = resolve; });
  core.subscribe(id, (event) => { events.push(event); if (event.state === state) reached(); });
  return { events, arrived };
}

/**
 * A stand-in engine: answers with the chunk's first byte as a word, or fails as told. `failNext(n, fill)` fails only
 * audio filled with `fill`, so a failure meant for one recording never lands on another still in line (a slow Mac
 * runner once transcribed an earlier recording after the failures were armed).
 */
function fakeEngine() {
  const calls: number[] = [];
  let failures = 0;
  let failFill: number | undefined;
  let gate: Promise<void> | null = null;
  const engine: Engine & { calls: number[]; failNext(n: number, fill?: number): void; hold(): () => void } = {
    calls,
    failNext(n, fill) { failures = n; failFill = fill; },
    hold() { let open!: () => void; gate = new Promise((resolve) => { open = resolve; }); return () => { gate = null; open(); }; },
    async transcribe(bytes) {
      calls.push(bytes[0]);
      if (gate) await gate;
      if (failures > 0 && (failFill === undefined || bytes[0] === failFill)) { failures--; throw new Error("engine crashed"); }
      return `word${bytes[0]}`;
    },
  };
  return engine;
}

let dir: string;
let clock = 1_000_000;
let engine: ReturnType<typeof fakeEngine>;
let core: DictationCore;
const make = () => createDictationCore({ root: dir, engine, now: () => clock, backoffMs: () => 1, maxAttempts: 3 });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dictation-core-"));
  clock = 1_000_000;
  engine = fakeEngine();
  core = make();
});
afterEach(async () => {
  await core.close();
  await rm(dir, { recursive: true, force: true });
});

describe("recordings", () => {
  test("a silent part never reaches the engine (Whisper makes up words for silence)", async () => {
    const rec = await core.start();
    await core.addChunk(rec.id, 0, pcm(3200, 7));
    await core.addChunk(rec.id, 1, new Uint8Array(32_000));
    await core.finish(rec.id, 2);
    await until(() => core.get(rec.id)?.state === "done", "done");
    assert.deepEqual(engine.calls, [7]);
    assert.equal(core.get(rec.id)?.text, "word7");
  });

  test("a chunk is on disk before the engine sees it", async () => {
    const release = engine.hold();
    const rec = await core.start();
    await core.addChunk(rec.id, 0, pcm(3200, 7));
    const files = await readdir(join(dir, "recordings", rec.id));
    assert.ok(files.includes("0000.pcm"));
    assert.equal((await stat(join(dir, "recordings", rec.id, "0000.pcm"))).size, 3200);
    release();
    await until(() => core.get(rec.id)?.chunks[0]?.state === "done", "chunk done");
  });

  test("partials arrive in order and the final joins every chunk", async () => {
    const rec = await core.start();
    const { events, arrived } = watch(core, rec.id, "done");
    await core.addChunk(rec.id, 0, pcm(10, 1));
    // A partial while still recording: wait for it rather than assume the engine beats finish() (slow runners don't).
    await until(() => events.some((event) => event.state === "recording" && event.text === "word1"), "the first partial");
    await core.addChunk(rec.id, 1, pcm(10, 2));
    await core.finish(rec.id, 3);
    await core.addChunk(rec.id, 2, pcm(10, 3));
    await arrived;
    assert.equal(core.get(rec.id)!.text, "word1 word2 word3");
    assert.deepEqual(engine.calls, [1, 2, 3], "FIFO");
    assert.ok(events.some((event) => event.state === "recording" && event.text === "word1"));
    assert.equal(events.at(-1)!.state, "done");
  });

  test("a chunk sent twice is stored and transcribed once", async () => {
    const rec = await core.start();
    await core.addChunk(rec.id, 0, pcm(10, 4));
    await core.addChunk(rec.id, 0, pcm(10, 4));
    await core.finish(rec.id, 1);
    await until(() => core.get(rec.id)?.state === "done");
    assert.deepEqual(engine.calls, [4]);
  });

  test("an engine failure retries with backoff, then succeeds", async () => {
    engine.failNext(2);
    const rec = await core.start();
    await core.addChunk(rec.id, 0, pcm(10, 5));
    await core.finish(rec.id, 1);
    await until(() => core.get(rec.id)?.state === "done");
    assert.equal(engine.calls.length, 3);
    assert.equal(core.get(rec.id)!.text, "word5");
  });

  test("after the last attempt the recording fails, keeps its audio, and Retry works", async () => {
    engine.failNext(3);
    const rec = await core.start();
    await core.addChunk(rec.id, 0, pcm(10, 6));
    await core.finish(rec.id, 1);
    await until(() => core.get(rec.id)?.state === "failed", "failed");
    assert.match(core.get(rec.id)!.error ?? "", /engine crashed/);
    assert.equal((await core.wav(rec.id)).length, 44 + 10, "audio still downloadable");
    await core.retry(rec.id);
    await until(() => core.get(rec.id)?.state === "done", "done after retry");
    assert.equal(core.get(rec.id)!.text, "word6");
  });

  test("slow is never failed: no timeout while the engine works", async () => {
    const release = engine.hold();
    const rec = await core.start();
    await core.addChunk(rec.id, 0, pcm(10, 8));
    await core.finish(rec.id, 1);
    clock += 10 * 60_000;
    await tick();
    assert.equal(core.get(rec.id)!.state, "transcribing");
    release();
    await until(() => core.get(rec.id)?.state === "done");
  });

  test("the WAV joins chunks in order", async () => {
    const rec = await core.start();
    await core.addChunk(rec.id, 1, pcm(4, 2));
    await core.addChunk(rec.id, 0, pcm(4, 1));
    const wav = await core.wav(rec.id);
    assert.deepEqual([...wav.slice(44)], [1, 1, 1, 1, 2, 2, 2, 2]);
  });

  test("cancel stops transcription but keeps the audio for the safety window", async () => {
    const rec = await core.start();
    await core.addChunk(rec.id, 0, pcm(10, 1));
    await core.cancel(rec.id);
    assert.equal(core.get(rec.id)!.state, "cancelled");
    assert.equal((await core.wav(rec.id)).length, 54);
  });
});

describe("never lose audio", () => {
  test("only inserted text older than 24 h is deleted", async () => {
    const used = await core.start();
    await core.addChunk(used.id, 0, pcm(10, 1));
    await core.finish(used.id, 1);
    const unused = await core.start();
    await core.addChunk(unused.id, 0, pcm(10, 2));
    await core.finish(unused.id, 1);
    engine.failNext(3, 3);
    const failed = await core.start();
    await core.addChunk(failed.id, 0, pcm(10, 3));
    await core.finish(failed.id, 1);
    await until(() => core.get(used.id)?.state === "done" && core.get(unused.id)?.state === "done" && core.get(failed.id)?.state === "failed");
    await core.markInserted(used.id);
    clock += DAY - 1;
    assert.deepEqual(await core.sweep(), []);
    clock += 2;
    assert.deepEqual(await core.sweep(), [used.id]);
    clock += 30 * DAY;
    assert.deepEqual(await core.sweep(), [], "unused text and failures stay until the user deletes them");
    assert.ok(core.get(unused.id) && core.get(failed.id));
  });

  test("a cancelled recording goes after 24 h", async () => {
    const rec = await core.start();
    await core.addChunk(rec.id, 0, pcm(10, 1));
    await core.cancel(rec.id);
    clock += DAY + 1;
    assert.deepEqual(await core.sweep(), [rec.id]);
  });

  test("a restart picks up untranscribed chunks", async () => {
    const release = engine.hold();
    const rec = await core.start();
    await core.addChunk(rec.id, 0, pcm(10, 9));
    await core.finish(rec.id, 1);
    await core.close();
    release();
    engine = fakeEngine();
    core = make();
    await core.ready();
    await until(() => core.get(rec.id)?.state === "done", "done after restart");
    assert.equal(core.get(rec.id)!.text, "word9");
  });

  test("meta.json survives as valid JSON", async () => {
    const rec = await core.start();
    await core.addChunk(rec.id, 0, pcm(10, 1));
    const meta = JSON.parse(await readFile(join(dir, "recordings", rec.id, "meta.json"), "utf8"));
    assert.equal(meta.id, rec.id);
  });

  test("delete removes a recording on request", async () => {
    const rec = await core.start();
    await core.addChunk(rec.id, 0, pcm(10, 1));
    await core.remove(rec.id);
    assert.equal(core.get(rec.id), undefined);
    await assert.rejects(stat(join(dir, "recordings", rec.id)));
  });

  test("ids from outside can't escape the folder", async () => {
    await assert.rejects(core.addChunk("../x", 0, pcm(1)));
    await assert.rejects(core.start({ id: "../../etc" }));
  });
});
