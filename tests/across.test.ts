// One line across the message box's host and this computer's own copy (client/across.ts): order by the renderer's
// stamp, never by either host's clock; one cross-copy gate per target; a Mac copy that goes away never blocks the line
// and nothing is delivered twice. Two fake copies, as in tests/devices.test.ts, running the real queue rule
// (server/dictation-core/queue.ts) and the real Line (client/line.ts).
import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { Across, crossGate, mergeLines, watchDeviceLine, type Engines, type PendingStamp, type QueueApi } from "../client/across.ts";
import { engineOn } from "../client/copy.ts";
import { registerCopy, RENDEZVOUS_VERSION, type DesktopHost, type DeviceEngine, type RegisteredCopy } from "../client/devices.ts";
import { Line, type Destination } from "../client/line.ts";
import { queueItems, type Claim } from "../server/dictation-core/queue.ts";
import type { Recording } from "../server/dictation-core/index.ts";
import type { DeviceInfo, QueueItem, RecordingSummary } from "../shared/contracts.ts";

const wait = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, what = "condition") { for (let i = 0; i < 400; i++) { if (check()) return; await wait(); } throw new Error(`timed out waiting for ${what}`); }

const MAC: DeviceInfo = { platform: "darwin", home: "/Users/alice/.paseo", hostname: "alice-laptop", pid: 4100, ppid: 4000 };
const DESKTOP: DesktopHost = { serverId: "srv_mac", home: "/Users/alice/.paseo", hostname: "alice-laptop", pid: 4000, platform: "darwin" };
const CHAT = "agent:dev-box:a1";
type Scope = Record<symbol, unknown>;

/** One copy's host with its own clock (`clock`), the real line rule and the server's claim rule. */
class FakeCopy implements QueueApi {
  readonly recs = new Map<string, Recording>();
  readonly claims = new Map<string, Claim>();
  readonly insertedCalls: string[] = [];
  down = false;
  clock: number;
  readonly name: string;
  constructor(name: string, clock: number) { this.name = name; this.clock = clock; }
  private up() { if (this.down) throw new Error(`${this.name} is unreachable`); }
  /** A stopped recording: `ready` when its text is final, else still transcribing. */
  add(id: string, options: { stampedAt?: number; ready?: boolean; target?: string } = {}): Recording {
    const rec: Recording = {
      id, createdAt: this.clock++, updatedAt: this.clock, state: options.ready === false ? "transcribing" : "done", total: 1,
      chunks: [{ seq: 0, bytes: 32_000, state: options.ready === false ? "queued" : "done", text: id, attempts: 0 }] as Recording["chunks"],
      text: `text of ${id}`, source: "composer", intent: "edit", target: options.target ?? CHAT,
      ...(options.stampedAt !== undefined ? { stampedAt: options.stampedAt } : {}),
    };
    this.recs.set(id, rec);
    return rec;
  }
  ready(id: string) { const rec = this.recs.get(id)!; rec.state = "done"; for (const chunk of rec.chunks) chunk.state = "done"; }
  items(): QueueItem[] { this.up(); return queueItems(this.recs.values(), this.claims, this.clock) as QueueItem[]; }
  summary(id: string): RecordingSummary { const rec = this.recs.get(id)!; return { id, createdAt: rec.createdAt, state: rec.state, text: rec.text, seconds: 1, pending: 0, source: rec.source }; }
  async claim({ id, owner }: { id: string; owner: string }) {
    this.up();
    const item = this.items().find((entry) => entry.id === id);
    if (!item) return { ok: false, reason: "gone" as const };
    const held = this.claims.get(id);
    if (held && held.until > this.clock && held.owner !== owner) return { ok: false, reason: "claimed" as const };
    if (item.state !== "ready") return { ok: false, reason: "not-ready" as const };
    if (!item.deliverable && !(held && held.owner === owner)) return { ok: false, reason: "earlier-first" as const };
    this.claims.set(id, { owner, until: this.clock + 30_000 });
    return { ok: true };
  }
  async inserted({ id }: { id: string }) { this.up(); this.insertedCalls.push(id); this.recs.get(id)!.insertedAt = this.clock; return this.summary(id); }
  async fallback({ id }: { id: string }) { this.up(); return this.summary(id); }
  async park({ id }: { id: string }) { this.up(); this.recs.get(id)!.parkedAt = this.clock; return this.summary(id); }
  async cancel({ id }: { id: string }) { this.up(); this.recs.get(id)!.state = "cancelled"; return this.summary(id); }
  async retry({ id }: { id: string }) { this.up(); return this.summary(id); }
}

/** One window: the merged line feeding the real Line, with a chat box that records what lands in it. */
function windowOn(host: FakeCopy, mac: FakeCopy, owner: string, pending: () => PendingStamp[] = () => [], chat: string[] = []) {
  let macHere = true;
  const engines = (): Engines => ({ host, device: macHere ? mac : null });
  const across = new Across({ engines, pending });
  const line = new Line({ owner, claim: across.claim, inserted: across.inserted, fallback: across.fallback });
  const landed: string[] = [];
  const box: Destination = { target: CHAT, insert: (text) => { landed.push(text); chat.push(text); return true; } };
  const refresh = () => {
    let device: QueueItem[] | null = null;
    if (macHere) { try { device = mac.items(); } catch { device = null; } }
    line.update(across.update(host.items(), device), [box]);
  };
  return { across, line, landed, refresh, macGone() { macHere = false; } };
}

async function drain(windows: { refresh(): void }[], done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) { for (const w of windows) w.refresh(); await wait(2); }
  assert.ok(done(), "the line drained");
}

describe("one line across two copies", () => {
  test("Mac clock ahead: order follows the renderer's stamp, and the host's later item waits for the Mac's", async () => {
    const host = new FakeCopy("dev-box", 1_000);
    const mac = new FakeCopy("mac", 9_000_000_000);
    mac.add("mac-1", { stampedAt: 5_000 });
    host.add("box-2", { stampedAt: 6_000 });
    const merged = mergeLines(host.items(), mac.items());
    assert.deepEqual(merged.map((item) => `${item.where}:${item.id}`), ["device:mac-1", "host:box-2"]);
    assert.deepEqual(crossGate("box-2", merged), { ok: false, reason: "earlier-first" });
    assert.deepEqual(crossGate("mac-1", merged), { ok: true });
    const w = windowOn(host, mac, "w1");
    await drain([w], () => w.landed.length === 2);
    assert.deepEqual(w.landed, ["text of mac-1", "text of box-2"]);
  });

  test("Mac clock behind: the host's earlier item goes first", async () => {
    const host = new FakeCopy("dev-box", 9_000_000_000);
    const mac = new FakeCopy("mac", 1);
    host.add("box-1", { stampedAt: 5_000 });
    mac.add("mac-2", { stampedAt: 6_000 });
    const merged = mergeLines(host.items(), mac.items());
    assert.deepEqual(merged.map((item) => item.id), ["box-1", "mac-2"]);
    assert.deepEqual(crossGate("mac-2", merged), { ok: false, reason: "earlier-first" });
    const w = windowOn(host, mac, "w1");
    await drain([w], () => w.landed.length === 2);
    assert.deepEqual(w.landed, ["text of box-1", "text of mac-2"]);
  });

  test("other targets aren't held back, each copy keeps its own order, and unstamped (older) items come first", () => {
    const host = new FakeCopy("dev-box", 100);
    const mac = new FakeCopy("mac", 1);
    host.add("box-old");
    host.add("box-a", { stampedAt: 3_000 });
    mac.add("mac-b", { stampedAt: 2_000, target: "composer:other" });
    const merged = mergeLines(host.items(), mac.items());
    assert.deepEqual(merged.map((item) => item.id), ["box-old", "mac-b", "box-a"]);
    assert.deepEqual(crossGate("box-a", merged), { ok: true });
  });

  test("an id in both lines moved to the host: the host's row stands", () => {
    const host = new FakeCopy("dev-box", 1);
    const mac = new FakeCopy("mac", 1);
    mac.add("rec-1", { stampedAt: 1_000 });
    host.add("rec-1", { stampedAt: 1_000, ready: false });
    const merged = mergeLines(host.items(), mac.items());
    assert.deepEqual(merged.map((item) => `${item.where}:${item.id}:${item.state}`), ["host:rec-1:transcribing"]);
  });

  test("a Mac item still uploading (not listed yet) holds the host's later item through this window's stamps", async () => {
    const host = new FakeCopy("dev-box", 1);
    const mac = new FakeCopy("mac", 1);
    host.add("box-2", { stampedAt: 2_000 });
    let pending: PendingStamp[] = [{ id: "mac-1", stampedAt: 1_000, target: CHAT, where: "device" }];
    const w = windowOn(host, mac, "w1", () => pending);
    for (let i = 0; i < 10; i++) { w.refresh(); await wait(2); }
    assert.deepEqual(w.landed, [], "box-2 waits for the Mac's earlier recording");
    mac.add("mac-1", { stampedAt: 1_000 });
    await drain([w], () => w.landed.length === 2);
    assert.deepEqual(w.landed, ["text of mac-1", "text of box-2"]);
    // A pending stamp for a recording that was listed and left the line (delivered) no longer holds anything.
    host.add("box-3", { stampedAt: 3_000 });
    await drain([w], () => w.landed.length === 3);
    pending = [];
  });

  test("two windows race on the same chat: each text lands once, in order", async () => {
    const host = new FakeCopy("dev-box", 1);
    const mac = new FakeCopy("mac", 50_000);
    mac.add("mac-1", { stampedAt: 1_000 });
    host.add("box-2", { stampedAt: 2_000 });
    mac.add("mac-3", { stampedAt: 3_000 });
    host.add("box-4", { stampedAt: 4_000 });
    // One chat, open in two windows.
    const chat: string[] = [];
    const a = windowOn(host, mac, "window-a", () => [], chat);
    const b = windowOn(host, mac, "window-b", () => [], chat);
    const all = () => [...a.landed, ...b.landed];
    // Both windows see the same lists at once and both try to deliver.
    await drain([a, b], () => all().length >= 4);
    await wait(20);
    for (const w of [a, b]) w.refresh();
    await wait(20);
    assert.equal(all().length, 4, "nothing delivered twice");
    assert.deepEqual(chat, ["text of mac-1", "text of box-2", "text of mac-3", "text of box-4"], "in the order they were spoken");
    assert.deepEqual([...mac.insertedCalls, ...host.insertedCalls].sort(), ["box-2", "box-4", "mac-1", "mac-3"]);
  });

  test("the Mac vanishes mid-claim after the text went in: the host's moved copy is marked inserted, not delivered again", async () => {
    const host = new FakeCopy("dev-box", 1);
    const mac = new FakeCopy("mac", 7_000_000);
    mac.add("mac-1", { stampedAt: 1_000 });
    host.add("box-2", { stampedAt: 2_000 });
    const w = windowOn(host, mac, "w1");
    // The Mac stops answering between the claim and "inserted".
    const realClaim = mac.claim.bind(mac);
    mac.claim = async (input) => { const out = await realClaim(input); mac.down = true; return out; };
    w.refresh();
    await until(() => w.landed.length === 1, "mac-1 landed");
    w.macGone();
    // The router moves the recording to the host with the same stamp (client/route.ts); it shows up there.
    host.add("mac-1", { stampedAt: 1_000, ready: false });
    w.refresh();
    await until(() => host.recs.get("mac-1")!.insertedAt !== undefined, "the host's copy marked inserted");
    host.ready("mac-1");
    await drain([w], () => w.landed.length === 2);
    for (let i = 0; i < 5; i++) { w.refresh(); await wait(2); }
    assert.deepEqual(w.landed, ["text of mac-1", "text of box-2"]);
  });

  test("the Mac vanishes holding a claim it never used: the moved copy keeps its place and the next item isn't blocked", async () => {
    const host = new FakeCopy("dev-box", 1);
    const mac = new FakeCopy("mac", 1);
    mac.add("mac-1", { stampedAt: 1_000 });
    host.add("box-2", { stampedAt: 2_000 });
    // A window that closed: it claimed mac-1 and went away.
    await mac.claim({ id: "mac-1", owner: "closed-window" });
    mac.down = true;
    const w = windowOn(host, mac, "w1");
    w.macGone();
    w.refresh();
    await wait(10);
    assert.deepEqual(w.landed, ["text of box-2"], "a gone Mac's stale line never blocks the host");
    // Its moved copy joins the host's line at its old place (ageMs; tests/queue.test.ts) and is delivered once.
  });

  test("park, cancel, retry and fallback go to the copy that holds the item", async () => {
    const host = new FakeCopy("dev-box", 1);
    const mac = new FakeCopy("mac", 1);
    mac.add("mac-1", { stampedAt: 1_000 });
    host.add("box-2", { stampedAt: 2_000 });
    const across = new Across({ engines: () => ({ host, device: mac }), pending: () => [] });
    across.update(host.items(), mac.items());
    await across.park({ id: "mac-1" });
    assert.ok(mac.recs.get("mac-1")!.parkedAt !== undefined);
    assert.equal(host.recs.get("box-2")!.parkedAt, undefined);
    await across.cancel({ id: "box-2" });
    assert.equal(host.recs.get("box-2")!.state, "cancelled");
  });
});

describe("watching the Mac's line", () => {
  test("a v1 copy counts as absent: no device line, so the merge is the host's alone", () => {
    const scope = {} as Scope;
    const registry = { shape: 1, copies: new Set<RegisteredCopy>(), listeners: new Set<() => void>() };
    scope[Symbol.for("paseo-dictation.rendezvous")] = registry;
    registry.copies.add({ version: 1, device: MAC, engine: {} as DeviceEngine });
    assert.notEqual(RENDEZVOUS_VERSION, 1);
    const seen: (QueueItem[] | null)[] = [];
    const stop = watchDeviceLine(DESKTOP, (items) => seen.push(items), scope);
    assert.deepEqual(seen, [null]);
    stop();
  });

  test("the Mac's line drops out the moment its copy unregisters", async () => {
    const scope = {} as Scope;
    let push: ((items: QueueItem[] | null) => void) | null = null;
    const engine = { watchQueue: (listener: (items: QueueItem[] | null) => void) => { push = listener; return () => { push = null; }; } } as unknown as DeviceEngine;
    const leave = registerCopy({ device: MAC, engine }, scope);
    const seen: (number | null)[] = [];
    const stop = watchDeviceLine(DESKTOP, (items) => seen.push(items ? items.length : null), scope);
    push!([{ id: "x" } as QueueItem]);
    leave();
    assert.deepEqual(seen, [1, null]);
    assert.equal(push, null, "the old watch is stopped");
    stop();
  });

  test("engineOn: through the copy's own subscription when it has one", () => {
    const events: (number | null)[] = [];
    let onEvent: ((event: { items: QueueItem[] }) => void) | null = null;
    let released = false;
    const engine = engineOn((() => Promise.reject(new Error("no rpc"))) as never, {
      subscribe: (_contract, _input, handler) => { onEvent = handler; return Object.assign(() => { released = true; }, { ready: Promise.resolve() }); },
    });
    const stop = engine.watchQueue((items) => events.push(items ? items.length : null));
    onEvent!({ items: [{ id: "a" } as QueueItem, { id: "b" } as QueueItem] });
    stop();
    assert.deepEqual(events, [2]);
    assert.ok(released);
  });

  test("engineOn without a subscription: reads the line only while it has items or a recording is going", async () => {
    let items: QueueItem[] = [];
    let reads = 0;
    let down = false;
    const rpc = (async (contract: { name: string }) => {
      if (down) throw new Error("gone");
      if (contract.name === "dictation.queue") { reads++; return { items }; }
      return { id: "r", createdAt: 1, state: "recording", text: "", seconds: 0, pending: 0, source: "composer" };
    }) as never;
    const engine = engineOn(rpc, { pollMs: 5 });
    const seen: (number | null)[] = [];
    const stop = engine.watchQueue((list) => seen.push(list ? list.length : null));
    await wait(40);
    assert.equal(reads, 1, "an empty line with nothing going is read once");
    await engine.start({ id: "rec-1" });
    await until(() => reads >= 4, "reads while recording");
    items = [{ id: "rec-1" } as QueueItem];
    await engine.finish({ id: "rec-1", total: 1 });
    await until(() => seen.at(-1) === 1, "the line shows it");
    down = true;
    await until(() => seen.at(-1) === null, "null when the copy stops answering");
    down = false;
    items = [];
    await until(() => seen.at(-1) === 0, "back, and empty");
    const settled = reads;
    await wait(40);
    assert.equal(reads, settled, "idle again: no more reads");
    stop();
  });
});
