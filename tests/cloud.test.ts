import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { FALLBACK_NOTE, NOTE_MAX, type LiveEngine, type UsageLine } from "../server/dictation-core/cloud.ts";
import { fakeCloud, type FakeCloud } from "../server/dictation-core/fake-cloud.ts";
import { createDictationCore, type DictationCore, type DictationEvent, type Engine } from "../server/dictation-core/index.ts";
import { sonioxProvider } from "../server/soniox.ts";
import { startMock } from "./soniox-mock.ts";

// Audio whose first byte names an invented word (fake-cloud.ts: 0 amber, 1 kettle, 2 orbit, 3 velvet, ...).
const pcm = (fill: number, bytes = 3200) => new Uint8Array(bytes).fill(fill);
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
async function until(check: () => boolean, label: string) {
  for (let i = 0; i < 2000; i++) { if (check()) return; await tick(); }
  throw new Error(`timed out waiting for ${label}`);
}
function watch(core: DictationCore, id: string) {
  const events: DictationEvent[] = [];
  core.subscribe(id, (event) => events.push(event));
  return events;
}

/** The local model: answers "local<first byte>", and counts calls (the cloud path must make none). */
function localEngine() {
  const calls: number[] = [];
  const engine: Engine & { calls: number[] } = { calls, async transcribe(bytes) { calls.push(bytes[0]!); await tick(); return `local${bytes[0]}`; } };
  return engine;
}

function liveFor(cloud: FakeCloud, key = "sk-invented-0000"): LiveEngine {
  return { open: (callbacks) => cloud.open({ key, language: "auto", sampleRate: 16_000, ...callbacks }), endTimeoutMs: 200 };
}

let dir: string;
let core: DictationCore;
let cloud: FakeCloud;
let local: ReturnType<typeof localEngine>;
const logs: string[] = [];
const usage: UsageLine[] = [];
const make = (live: LiveEngine | undefined) => createDictationCore({ root: dir, engine: local, live, backoffMs: () => 1, maxAttempts: 2, log: (line) => logs.push(line), onUsage: (line) => usage.push(line) });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dictation-cloud-"));
  cloud = fakeCloud();
  local = localEngine();
  logs.length = 0;
  usage.length = 0;
});
afterEach(async () => {
  await core?.close();
  await rm(dir, { recursive: true, force: true });
});

describe("the cloud engine", () => {
  test("live text arrives while speaking, and Done needs no local pass", async () => {
    core = make(liveFor(cloud));
    const rec = await core.start({ id: "cloud-live-1" });
    const events = watch(core, rec.id);
    // Live frames as the mic hears them (sample offsets), before any part is cut.
    await core.stream(rec.id, 0, pcm(0));
    await core.stream(rec.id, 1600, pcm(1));
    await core.stream(rec.id, 3200, pcm(2));
    await until(() => events.some((event) => event.text === "amber kettle orbit"), "live text");
    assert.equal(events.at(-1)!.state, "recording");
    // The cut part holds the same audio: nothing is sent twice.
    const part = new Uint8Array(9600);
    part.set(pcm(0), 0); part.set(pcm(1), 3200); part.set(pcm(2), 6400);
    await core.addChunk(rec.id, 0, part);
    await core.finish(rec.id, 1);
    await until(() => core.get(rec.id)!.state === "done", "done");
    assert.equal(core.get(rec.id)!.text, "amber kettle orbit");
    assert.equal(cloud.opened[0]!.writes.length, 3);
    assert.deepEqual(local.calls, [], "the local model never ran");
    assert.equal(core.get(rec.id)!.note, undefined, "no note when the cloud answered");
    await until(() => usage.length === 1, "one usage line");
    assert.deepEqual({ ...usage[0], at: "", seconds: 0 }, { v: 1, id: rec.id, provider: "fake", model: "invented-1", kind: "dictation", outcome: "ok", at: "", seconds: 0, source: "metered" });
    assert.ok(usage[0]!.seconds >= 0 && usage[0]!.seconds < 60);
  });

  test("parts alone (no live frames: the endpoint, the socket) stream in order, even when they arrive out of order", async () => {
    core = make(liveFor(cloud));
    const rec = await core.start({ id: "cloud-parts-1" });
    await core.addChunk(rec.id, 1, pcm(4));
    await core.addChunk(rec.id, 0, pcm(3));
    await core.addChunk(rec.id, 2, pcm(5));
    await core.finish(rec.id, 3);
    await until(() => core.get(rec.id)!.state === "done", "done");
    assert.equal(core.get(rec.id)!.text, "velvet lantern pebble");
    assert.deepEqual(local.calls, []);
  });

  test("a stream that drops mid-way falls back to the local model for every part, with a note", async () => {
    cloud.failAfterWrites = 1;
    core = make(liveFor(cloud));
    const rec = await core.start({ id: "cloud-drop-1" });
    const events = watch(core, rec.id);
    await core.addChunk(rec.id, 0, pcm(1));
    await core.addChunk(rec.id, 1, pcm(2));
    await core.finish(rec.id, 2);
    await until(() => core.get(rec.id)!.state === "done", "done");
    assert.equal(core.get(rec.id)!.text, "local1 local2");
    assert.equal(core.get(rec.id)!.note, FALLBACK_NOTE);
    assert.deepEqual(core.get(rec.id)!.cloudFallback, { provider: "The cloud engine", reason: "no-answer" }, "data for the bar's words (fallbackWords)");
    assert.ok(FALLBACK_NOTE.length <= NOTE_MAX, "the bar's note fits one line on a phone");
    assert.ok(events.some((event) => event.note === FALLBACK_NOTE), "the bar hears about it");
    assert.ok(cloud.opened[0]!.closed, "the stream is closed");
    await until(() => usage.length === 1, "a dropped stream still bills what it streamed");
    assert.equal(usage[0]!.outcome, "fallback");
  });

  test("a provider that refuses to connect falls back", async () => {
    cloud.failOpen = true;
    core = make(liveFor(cloud));
    const rec = await core.start({ id: "cloud-refuse-1" });
    await core.addChunk(rec.id, 0, pcm(6));
    await core.finish(rec.id, 1);
    await until(() => core.get(rec.id)!.state === "done", "done");
    assert.equal(core.get(rec.id)!.text, "local6");
    assert.equal(core.get(rec.id)!.note, FALLBACK_NOTE);
    await tick();
    assert.equal(usage.length, 0, "a stream that never opened bills nothing");
  });

  test("no final text in time after the last audio: the local model takes over (slow is never failed)", async () => {
    cloud.hangEnd = true;
    core = make(liveFor(cloud));
    const rec = await core.start({ id: "cloud-hang-1" });
    await core.addChunk(rec.id, 0, pcm(7));
    await core.finish(rec.id, 1);
    await until(() => core.get(rec.id)!.state === "done", "done");
    assert.equal(core.get(rec.id)!.text, "local7");
    assert.equal(core.get(rec.id)!.note, FALLBACK_NOTE);
  });

  // The end deadline measures the provider's silence, never audio still waiting to go out (AGENTS.md "The cloud
  // engine": "the end deadline counts from the last audio the provider got and its last answer"). Invented audio only.
  test("a recording handed over faster than real time (the socket, Retry) waits for Soniox's pacing: no drop", async () => {
    const mock = await startMock({ key: "snx-invented-key-7c1d" });
    try {
      const soniox = sonioxProvider({ url: mock.url });
      core = make({ open: (callbacks) => soniox.open({ key: "snx-invented-key-7c1d", language: "auto", sampleRate: 16_000, ...callbacks }), endTimeoutMs: 300, label: () => "Soniox" });
      const rec = await core.start({ id: "cloud-burst-1" });
      // Five parts of 1 s, all at once, like a voice note from another plugin: the adapter sends them at real time
      // (plus its burst allowance), so the last one leaves about 2 s later, far past the 300 ms deadline.
      for (let seq = 0; seq < 5; seq++) await core.addChunk(rec.id, seq, pcm(seq, 32_000));
      await core.finish(rec.id, 5);
      await until(() => core.get(rec.id)!.state === "done", "done");
      assert.equal(core.get(rec.id)!.cloudFallback, undefined, "Soniox wasn't dropped");
      assert.equal(core.get(rec.id)!.text, "amber kettle orbit velvet lantern");
      assert.deepEqual(local.calls, [], "the local model never ran");
    } finally {
      await mock.close();
    }
  });

  test("a provider still answering after the last audio is slow, not dropped: each answer restarts the deadline", async () => {
    cloud.slowEndMs = 700;
    core = make(liveFor(cloud));
    const rec = await core.start({ id: "cloud-slow-1" });
    await core.addChunk(rec.id, 0, pcm(1));
    await core.addChunk(rec.id, 1, pcm(2));
    await core.finish(rec.id, 2);
    await until(() => core.get(rec.id)!.state === "done", "done");
    assert.equal(core.get(rec.id)!.cloudFallback, undefined);
    assert.equal(core.get(rec.id)!.text, "kettle orbit");
    assert.deepEqual(local.calls, []);
  });

  test("no cloud engine (no key): local as before, no note", async () => {
    core = make({ open: () => null });
    const rec = await core.start({ id: "cloud-none-1" });
    await core.addChunk(rec.id, 0, pcm(8));
    await core.finish(rec.id, 1);
    await until(() => core.get(rec.id)!.state === "done", "done");
    assert.equal(core.get(rec.id)!.text, "local8");
    assert.equal(core.get(rec.id)!.note, undefined);
    assert.equal(cloud.opened.length, 0);
  });

  test("a restart mid-recording sends the saved parts to the local model", async () => {
    cloud.hangEnd = true;
    core = make(liveFor(cloud));
    const rec = await core.start({ id: "cloud-restart-1" });
    await core.addChunk(rec.id, 0, pcm(9));
    await core.finish(rec.id, 1);
    await core.close();
    core = make(liveFor(fakeCloud()));
    await core.ready();
    await until(() => core.get(rec.id)?.state === "done", "done after restart");
    assert.equal(core.get(rec.id)!.text, "local9");
  });

  test("cancel closes the stream", async () => {
    core = make(liveFor(cloud));
    const rec = await core.start({ id: "cloud-cancel-1" });
    await core.stream(rec.id, 0, pcm(1));
    await until(() => cloud.opened.length === 1, "opened");
    await core.cancel(rec.id);
    await until(() => cloud.opened[0]!.closed, "closed");
    assert.deepEqual(local.calls, []);
  });

  test("logs never carry the key or the words", async () => {
    cloud.failAfterWrites = 1;
    core = make(liveFor(cloud, "sk-invented-secret-4242"));
    const rec = await core.start({ id: "cloud-logs-1" });
    await core.addChunk(rec.id, 0, pcm(0));
    await core.addChunk(rec.id, 1, pcm(1));
    await core.finish(rec.id, 2);
    await until(() => core.get(rec.id)!.state === "done", "done");
    const all = logs.join("\n");
    assert.ok(logs.length > 0, "the fallback is logged");
    for (const secret of ["sk-invented-secret-4242", "amber", "kettle", "local0", "invented provider"]) assert.ok(!all.includes(secret), `log has ${secret}`);
  });

  test("a drop mid-recording keeps the cloud's words up to the last whole part and stitches the rest from the local model, in order", async () => {
    cloud.failAfterWrites = 2;
    core = make({ ...liveFor(cloud), label: () => "Soniox" });
    const rec = await core.start({ id: "cloud-stitch-1" });
    const events = watch(core, rec.id);
    // Three parts of 2 s each (64,000 bytes): the cloud makes the first two final, then drops.
    await core.addChunk(rec.id, 0, pcm(0, 64_000));
    await core.addChunk(rec.id, 1, pcm(1, 64_000));
    await core.addChunk(rec.id, 2, pcm(2, 64_000));
    await core.finish(rec.id, 3);
    await until(() => core.get(rec.id)!.state === "done", "done");
    assert.equal(core.get(rec.id)!.text, "amber kettle local2");
    assert.deepEqual(local.calls, [2], "only the part after the drop ran locally");
    const note = "Local from 0:04 (Soniox dropped)";
    assert.equal(core.get(rec.id)!.note, note);
    assert.deepEqual(core.get(rec.id)!.cloudFallback, { provider: "Soniox", reason: "dropped", localFromMs: 4000 });
    assert.ok(events.some((event) => event.cloudFallback?.localFromMs === 4000));
    assert.ok(note.length <= NOTE_MAX, "fits one phone line");
    assert.ok(events.some((event) => event.note === note));
  });

  test("Retry runs a saved recording through the cloud engine when it's on", async () => {
    let on = false;
    core = make({ open: (callbacks) => (on ? cloud.open({ key: "sk-invented-0000", language: "auto", sampleRate: 16_000, ...callbacks }) : null), endTimeoutMs: 200 });
    const rec = await core.start({ id: "cloud-retry-1" });
    await core.addChunk(rec.id, 0, pcm(3));
    await core.addChunk(rec.id, 1, pcm(4));
    await core.finish(rec.id, 2);
    await until(() => core.get(rec.id)!.state === "done", "done locally");
    assert.equal(core.get(rec.id)!.text, "local3 local4");
    on = true;
    await core.retry(rec.id);
    await until(() => core.get(rec.id)!.state === "done" && core.get(rec.id)!.text === "velvet lantern", "done through the cloud");
    assert.deepEqual(local.calls, [3, 4], "the local model didn't run again");
    await until(() => usage.length === 1, "usage");
    assert.equal(usage[0]!.kind, "retry");
  });

  test("the cloud's language tags set the text direction", async () => {
    core = make(liveFor(cloud));
    const rec = await core.start({ id: "cloud-dir-1" });
    const events = watch(core, rec.id);
    await core.addChunk(rec.id, 0, pcm(200));
    await core.finish(rec.id, 1);
    await until(() => core.get(rec.id)!.state === "done", "done");
    assert.equal(core.get(rec.id)!.dir, "rtl");
    assert.ok(events.some((event) => event.dir === "rtl"));
  });

  test("when the engine says why it stays local (the monthly cap), the bar says so", async () => {
    const why = "Monthly cap reached; local now";
    core = make({ open: () => null, why: () => ({ provider: "Soniox", reason: "cap" as const }) });
    const rec = await core.start({ id: "cloud-cap-1" });
    await core.addChunk(rec.id, 0, pcm(5));
    await core.finish(rec.id, 1);
    await until(() => core.get(rec.id)!.state === "done", "done");
    assert.equal(core.get(rec.id)!.note, why);
    assert.deepEqual(core.get(rec.id)!.cloudFallback, { provider: "Soniox", reason: "cap" });
  });
});
