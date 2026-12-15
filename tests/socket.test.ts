import { strict as assert } from "node:assert";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, test } from "node:test";
import { createDictationCore, type DictationCore } from "../server/dictation-core/index.ts";
import { serveSocket, type SocketServer } from "../server/dictation-core/socket.ts";

let dir: string;
let core: DictationCore;
let server: SocketServer;
let socket: Socket;
const lines: any[] = [];
let nextId = 1;
let warmed = 0;
const lineWaits = new Set<{ match: (line: any) => boolean; resolve: (line: any) => void }>();
/** The first line (seen or still to come) that matches: events are awaited, never polled (AGENTS.md "Events trail the state"). */
function lineWhere(match: (line: any) => boolean): Promise<any> {
  const seen = lines.find(match);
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

before(async () => {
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
});
after(async () => {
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
    assert.deepEqual(await call("hello"), { version: 2 });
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
    assert.deepEqual(await call("hello"), { version: 2 });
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

  test("a second engine leaves a live socket alone", async () => {
    assert.equal(await serveSocket(server.path, core, { status: async () => null, warm: async () => ({ ok: true, problem: null }) }), null);
  });
});
