// The recording queue (AGENTS.md "The recording queue"): a new recording never waits for earlier ones; each is saved
// first, transcribed in line, and delivered in line per target through one gate (claim), whose lease frees a window
// that went away.
import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { createDictationCore, type DictationCore, type Engine, type QueueItem } from "../server/dictation-core/index.ts";

const pcm = (n: number, fill = 1) => new Uint8Array(n).fill(fill);

/** Answers with the part's first byte as a word; `hold(byte)` keeps that part in the engine until released. */
function fakeEngine() {
  const calls: number[] = [];
  const gates = new Map<number, { promise: Promise<void>; open: () => void }>();
  const engine: Engine & { calls: number[]; hold(byte: number): () => void } = {
    calls,
    hold(byte) {
      let open!: () => void;
      const promise = new Promise<void>((resolve) => { open = resolve; });
      gates.set(byte, { promise, open });
      return () => { gates.delete(byte); open(); };
    },
    async transcribe(bytes) {
      calls.push(bytes[0]!);
      await gates.get(bytes[0]!)?.promise;
      return `word${bytes[0]}`;
    },
  };
  return engine;
}

/** Resolves with the first whole line that matches; subscribe before acting. Never polls, never sleeps. */
function lineWhere(core: DictationCore, match: (items: QueueItem[]) => boolean): Promise<QueueItem[]> {
  const now = core.queue();
  if (match(now)) return Promise.resolve(now);
  return new Promise((resolve) => {
    const stop = core.subscribeQueue((items) => { if (match(items)) { stop(); resolve(items); } });
  });
}
const item = (items: QueueItem[], id: string) => items.find((entry) => entry.id === id);

let dir: string;
let clock = 1_000_000;
let engine: ReturnType<typeof fakeEngine>;
let core: DictationCore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dictation-queue-"));
  clock = 1_000_000;
  engine = fakeEngine();
  core = createDictationCore({ root: dir, engine, now: () => clock++, backoffMs: () => 1, leaseMs: 40 });
});
afterEach(async () => {
  await core.close();
  await rm(dir, { recursive: true, force: true });
});

async function recorded(id: string, bytes: number[], where: { intent?: "send" | "edit"; target?: string } = {}) {
  await core.start({ id });
  for (const [seq, byte] of bytes.entries()) await core.addChunk(id, seq, pcm(10, byte));
  await core.finish(id, bytes.length, where);
}

describe("the recording queue", () => {
  test("a second recording starts while the first transcribes, and waits its turn", async () => {
    const release = engine.hold(1);
    await recorded("first01", [1, 2], { intent: "send", target: "agent:dev-box:a1" });
    await core.start({ id: "second1" });
    await core.addChunk("second1", 0, pcm(10, 3));
    let line = core.queue();
    assert.deepEqual(line.map((entry) => entry.id), ["first01"], "the live recording isn't in the line yet");
    await core.finish("second1", 1, { intent: "edit", target: "agent:dev-box:a1" });
    line = core.queue();
    assert.deepEqual(line.map((entry) => [entry.id, entry.state, entry.position]), [["first01", "transcribing", 1], ["second1", "waiting", 2]]);
    assert.deepEqual([item(line, "first01")!.parts, item(line, "first01")!.pending], [2, 2]);
    release();
    line = await lineWhere(core, (items) => items.every((entry) => entry.state === "ready"));
    assert.deepEqual(engine.calls, [1, 2, 3], "in line: every part of the first before the second");
    assert.equal(item(line, "second1")!.text, "word3");
    assert.equal(item(line, "second1")!.intent, "edit");
  });

  test("an older recording's late part still goes before a newer recording's parts", async () => {
    const release = engine.hold(1);
    await core.start({ id: "older01" });
    await core.addChunk("older01", 0, pcm(10, 1));
    await core.start({ id: "newer01" });
    await core.addChunk("newer01", 0, pcm(10, 5));
    await core.addChunk("older01", 1, pcm(10, 2));
    release();
    await core.finish("older01", 2);
    await core.finish("newer01", 1);
    await lineWhere(core, (items) => items.length === 2 && items.every((entry) => entry.state === "ready"));
    assert.deepEqual(engine.calls, [1, 2, 5]);
  });

  test("a stopped recording whose parts are still arriving is uploading", async () => {
    await core.start({ id: "upload1" });
    await core.addChunk("upload1", 0, pcm(10, 1));
    await core.finish("upload1", 3);
    assert.equal(item(core.queue(), "upload1")!.state, "uploading");
    assert.equal(item(core.queue(), "upload1")!.parts, 3);
  });

  test("deliveries to one target go in recording order, through claim", async () => {
    const release = engine.hold(1);
    await recorded("first01", [1], { intent: "send", target: "agent:dev-box:a1" });
    await recorded("second1", [2], { intent: "send", target: "agent:dev-box:a1" });
    await recorded("other01", [3], { intent: "send", target: "composer:c9" });
    // The engine is held on the first; nothing else is ready yet.
    assert.deepEqual(core.claim("second1", "w1"), { ok: false, reason: "not-ready" });
    release();
    const line = await lineWhere(core, (items) => items.every((entry) => entry.state === "ready"));
    assert.deepEqual(line.map((entry) => [entry.id, entry.deliverable]), [["first01", true], ["second1", false], ["other01", true]], "another target doesn't wait");
    assert.deepEqual(core.claim("second1", "w1"), { ok: false, reason: "earlier-first" });
    assert.deepEqual(core.claim("first01", "w1"), { ok: true });
    assert.deepEqual(core.claim("first01", "w2"), { ok: false, reason: "claimed" }, "a second window leaves it");
    assert.deepEqual(core.claim("first01", "w1"), { ok: true }, "the same window renews its claim");
    await core.markInserted("first01");
    assert.equal(item(core.queue(), "second1")!.deliverable, true);
    assert.deepEqual(core.claim("second1", "w2"), { ok: true });
  });

  test("a recording moved here from another copy keeps its place (ageMs) and carries the client's stamp", async () => {
    await recorded("later01", [1], { intent: "edit", target: "agent:dev-box:a1" });
    // Started 5 s before later01 on the window's clock, moved here afterwards (client/route.ts).
    await core.start({ id: "moved01", stampedAt: 1_700_000_000_000, ageMs: 5_000 });
    await core.addChunk("moved01", 0, pcm(10, 2));
    await core.finish("moved01", 1, { intent: "edit", target: "agent:dev-box:a1" });
    const line = await lineWhere(core, (items) => items.length === 2 && items.every((entry) => entry.state === "ready"));
    assert.deepEqual(line.map((entry) => entry.id), ["moved01", "later01"]);
    assert.equal(item(line, "moved01")!.stampedAt, 1_700_000_000_000);
    assert.equal(item(line, "later01")!.stampedAt, undefined);
    assert.deepEqual(core.claim("later01", "w1"), { ok: false, reason: "earlier-first" });
    // Kept on disk: a restarted host has the same order and stamp.
    await core.close();
    core = createDictationCore({ root: dir, engine, now: () => clock++, backoffMs: () => 1, leaseMs: 40 });
    await core.ready();
    assert.deepEqual(core.queue().map((entry) => [entry.id, entry.stampedAt]), [["moved01", 1_700_000_000_000], ["later01", undefined]]);
  });

  test("a claim whose window went away frees the item when its lease ends", async () => {
    await recorded("first01", [1], { intent: "send", target: "agent:dev-box:a1" });
    await lineWhere(core, (items) => item(items, "first01")?.deliverable === true);
    assert.deepEqual(core.claim("first01", "gone-window"), { ok: true });
    assert.equal(item(core.queue(), "first01")!.deliverable, false);
    // The lease ends (40 ms here, 30 s for real) and every window hears that it's deliverable again.
    clock += 1_000;
    await lineWhere(core, (items) => item(items, "first01")?.deliverable === true);
    assert.deepEqual(core.claim("first01", "w2"), { ok: true });
  });

  test("a closed connection drops its claims at once", async () => {
    await recorded("first01", [1], { target: "composer:c1" });
    await lineWhere(core, (items) => item(items, "first01")?.deliverable === true);
    core.claim("first01", "socket:1");
    core.release("socket:1");
    assert.equal(item(core.queue(), "first01")!.deliverable, true);
  });

  test("a Send that fell back to Edit keeps its reason; X leaves the line but never the recording", async () => {
    await recorded("first01", [1], { intent: "send", target: "agent:dev-box:a1" });
    await recorded("second1", [2], { intent: "send", target: "agent:dev-box:a1" });
    await lineWhere(core, (items) => items.every((entry) => entry.state === "ready"));
    await core.fallback("first01", "attachments");
    assert.deepEqual([item(core.queue(), "first01")!.intent, item(core.queue(), "first01")!.fallback], ["edit", "attachments"]);
    await core.park("first01");
    assert.equal(item(core.queue(), "first01"), undefined, "out of the line");
    assert.equal(core.get("first01")!.text, "word1", "still saved, for Settings");
    assert.equal(item(core.queue(), "second1")!.deliverable, true, "the next one is free");
  });

  test("Retry puts a recording back at the end of the line", async () => {
    await recorded("first01", [1], { target: "composer:c1" });
    await lineWhere(core, (items) => item(items, "first01")?.state === "ready");
    await core.park("first01");
    await recorded("second1", [2], { target: "composer:c2" });
    await core.retry("first01");
    const line = await lineWhere(core, (items) => items.length === 2);
    assert.deepEqual(line.map((entry) => entry.id), ["second1", "first01"]);
  });

  test("the line is the same after a restart (intent, target, order)", async () => {
    await recorded("first01", [1], { intent: "send", target: "agent:dev-box:a1" });
    await lineWhere(core, (items) => item(items, "first01")?.state === "ready");
    await core.close();
    core = createDictationCore({ root: dir, engine, now: () => clock++ });
    await core.ready();
    const again = item(core.queue(), "first01")!;
    assert.deepEqual([again.intent, again.target, again.deliverable], ["send", "agent:dev-box:a1", true]);
  });
});
