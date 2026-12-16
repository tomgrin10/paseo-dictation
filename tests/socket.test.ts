import { strict as assert } from "node:assert";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { describe, test } from "node:test";
import { createDictationCore, type DictationCore } from "../server/dictation-core/index.ts";
import { serveSocket, type SocketServer } from "../server/dictation-core/socket.ts";
import { fileSetup } from "./hooks.ts";

let dir: string;
let core: DictationCore;
let server: SocketServer;
let socket: Socket;
const lines: any[] = [];
let nextId = 1;
let warmed = 0;
const lineWaits = new Set<{ match: (line: any) => boolean; resolve: (line: any) => void }>();
/** The first line (seen, unless `fresh`, or still to come) that matches: events are awaited, never polled (AGENTS.md "Events trail the state"). */
function lineWhere(match: (line: any) => boolean, fresh = false): Promise<any> {
  const seen = fresh ? undefined : lines.find(match);
  return seen ? Promise.resolve(seen) : new Promise((resolve) => lineWaits.add({ match, resolve }));
}

function call(op: string, args: Record<string, unknown> = {}): Promise<any> {
  const id = nextId++;
  socket.write(`${JSON.stringify({ id, op, ...args })}\n`);
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      const reply = lines.find((line) => line.id === id);
      if (!reply) return;
      clearInterval(timer);
      reply.ok ? resolve(reply.result) : reject(new Error(reply.error));
    }, 2);
  });
}

fileSetup(async () => {
  dir = await mkdtemp(join(tmpdir(), "dictation-socket-"));
  core = createDictationCore({ root: dir, engine: { transcribe: async (pcm) => `heard ${pcm.length}` } });
  server = (await serveSocket(join(dir, "engine.sock"), core, { status: async () => ({ state: "ready" }), warm: async () => { warmed++; return { ok: true, problem: null }; } }))!;
  socket = connect(server.path);
  createInterface({ input: socket }).on("line", (line) => {
    const parsed = JSON.parse(line);
    lines.push(parsed);
    for (const wait of [...lineWaits]) if (wait.match(parsed)) { lineWaits.delete(wait); wait.resolve(parsed); }
  });
  await new Promise((resolve) => socket.once("connect", resolve));
}, async () => {
  socket.destroy();
  await server.close();
  await core.close();
  await rm(dir, { recursive: true, force: true });
});

describe("socket", () => {
  test("only this user can open it", async () => {
    assert.equal((await stat(server.path)).mode & 0o777, 0o600);
  });

  test("hello names the version", async () => {
    assert.deepEqual(await call("hello"), { version: 3 });
  });

  test("a whole recording through the socket, with live events", async () => {
    const rec = await call("start", { source: "follow-up" });
    assert.equal(rec.source, "follow-up");
    await call("watch", { recording: rec.id });
    await call("chunk", { recording: rec.id, seq: 0, pcm: Buffer.alloc(8, 7).toString("base64") });
    await call("finish", { recording: rec.id, total: 1 });
    const done = await lineWhere((line) => line.event?.id === rec.id && line.event?.state === "done");
    assert.equal(done.event.text, "heard 8");
    await call("inserted", { recording: rec.id });
    assert.ok((await call("get", { recording: rec.id })).insertedAt);
    const { wav } = await call("wav", { recording: rec.id });
    assert.equal(Buffer.from(wav, "base64").length, 44 + 8);
  });

  test("bad requests get an error, not a crash", async () => {
    await assert.rejects(call("chunk", { recording: "abcdefgh", seq: -1, pcm: "" }), /required|whole number/);
    await assert.rejects(call("nope"), /Unknown op/);
    assert.deepEqual(await call("hello"), { version: 3 });
  });

  test("start takes the caller's own recording id, so the caller can keep each part before the engine answers", async () => {
    const rec = await call("start", { recording: "fu-abc123", source: "follow-up" });
    assert.equal(rec.id, "fu-abc123");
    assert.equal((await call("start", { recording: "fu-abc123", source: "follow-up" })).id, "fu-abc123");
    await assert.rejects(call("start", { recording: "../../etc" }), /recording/);
    await call("cancel", { recording: "fu-abc123" });
  });

  test("warm loads the model when the mic is pressed", async () => {
    assert.deepEqual(await call("warm"), { ok: true, problem: null });
    assert.equal(warmed, 1);
  });

  test("the queue through the socket: intent and target at finish, the line host-wide, claims end with the connection", async () => {
    await call("watchQueue");
    const rec = await call("start", { recording: "fu-queue1", source: "follow-up" });
    await call("chunk", { recording: rec.id, seq: 0, pcm: Buffer.alloc(8, 7).toString("base64") });
    await call("finish", { recording: rec.id, total: 1, intent: "send", target: "agent:dev-box:a1" });
    const ready = await lineWhere((line) => line.queue?.some((entry: any) => entry.id === rec.id && entry.deliverable));
    assert.deepEqual(ready.queue.find((entry: any) => entry.id === rec.id).target, "agent:dev-box:a1");
    assert.deepEqual(await call("claim", { recording: rec.id }), { ok: true });
    // Another connection (another window) can't take it while this one holds it, and can once this one closes.
    const other = connect(server.path);
    const otherLines: any[] = [];
    createInterface({ input: other }).on("line", (line) => otherLines.push(JSON.parse(line)));
    await new Promise((resolve) => other.once("connect", resolve));
    const ask = (id: number) => new Promise<any>((resolve) => {
      other.write(`${JSON.stringify({ id, op: "claim", recording: rec.id })}\n`);
      const timer = setInterval(() => { const reply = otherLines.find((line) => line.id === id); if (reply) { clearInterval(timer); resolve(reply.result); } }, 2);
    });
    assert.deepEqual(await ask(1), { ok: false, reason: "claimed" });
    await assert.rejects(call("finish", { recording: rec.id, total: 1, intent: "shout" }), /intent/);
    await call("fallback", { recording: rec.id, reason: "send-failed" });
    assert.equal((await call("queue")).find((entry: any) => entry.id === rec.id).fallback, "send-failed");
    await call("park", { recording: rec.id });
    assert.equal((await call("queue")).some((entry: any) => entry.id === rec.id), false);
    other.destroy();
  });

  test("a closed connection's claim frees the item for the next window", async () => {
    const first = connect(server.path);
    await new Promise((resolve) => first.once("connect", resolve));
    const rec = await call("start", { recording: "fu-queue2" });
    await call("chunk", { recording: rec.id, seq: 0, pcm: Buffer.alloc(8, 7).toString("base64") });
    await call("finish", { recording: rec.id, total: 1, target: "composer:c1" });
    await lineWhere((line) => line.queue?.some((entry: any) => entry.id === rec.id && entry.deliverable));
    const firstLines: any[] = [];
    createInterface({ input: first }).on("line", (line) => firstLines.push(JSON.parse(line)));
    first.write(`${JSON.stringify({ id: 1, op: "claim", recording: rec.id })}\n`);
    await new Promise<void>((resolve) => { const timer = setInterval(() => { if (firstLines.some((line) => line.id === 1)) { clearInterval(timer); resolve(); } }, 2); });
    assert.deepEqual(firstLines.find((line) => line.id === 1).result, { ok: true });
    const freed = lineWhere((line) => line.queue?.some((entry: any) => entry.id === rec.id && entry.deliverable), true);
    first.destroy();
    await freed;
    assert.deepEqual(await call("claim", { recording: rec.id }), { ok: true });
    await call("park", { recording: rec.id });
  });

  test("a second engine leaves a live socket alone", async () => {
    assert.equal(await serveSocket(server.path, core, { status: async () => null, warm: async () => ({ ok: true, problem: null }) }), null);
  });
});
