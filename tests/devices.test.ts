import { strict as assert } from "node:assert";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { DictationService } from "../server/service.ts";
import { SettingsFile } from "../server/settings-file.ts";
import { dictationTools } from "../server/tools.ts";
import { describe, test } from "node:test";
import { chooseWhere, findThisDevice, isRegistered, movedLeftovers, savedSetting, isThisDevice, onCopiesChange, registerCopy, RENDEZVOUS_VERSION, type DesktopHost, type DeviceEngine, type RegisteredCopy } from "../client/devices.ts";
import { Router } from "../client/route.ts";
import { DictationSession } from "../client/session.ts";
import { transcribeOnGetRpc, type DeviceInfo, type DictationEventInfo, type RecordingSummary, type TranscribeOn } from "../shared/contracts.ts";

const wait = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, what = "condition") { for (let i = 0; i < 400; i++) { if (check()) return; await wait(); } throw new Error(`timed out waiting for ${what}`); }

const MAC: DeviceInfo = { platform: "darwin", home: "/Users/alice/.paseo", hostname: "alice-laptop", pid: 4100, ppid: 4000 };
const DESKTOP: DesktopHost = { serverId: "srv_mac", home: "/Users/alice/.paseo/", hostname: "alice-laptop", pid: 4000, platform: "darwin" };
const BOX: DeviceInfo = { platform: "linux", home: "/home/alice/.paseo", hostname: "dev-box", pid: 900, ppid: 800 };

/** One copy's host: keeps every part, "transcribes" each as `p<seq>`, and finishes when all parts are in. */
class FakeHost implements DeviceEngine {
  readonly recs = new Map<string, { parts: Map<number, string>; total: number | null; state: RecordingSummary["state"]; inserted: boolean }>();
  readonly calls: string[] = [];
  readonly listeners = new Set<(event: DictationEventInfo) => void>();
  down = false;
  /** Never finishes transcribing (a slow engine). */
  hold = false;
  model: string | null = "Whisper Turbo";
  readonly name: string;
  constructor(name: string) { this.name = name; }
  private check(call: string) { if (this.down) throw new Error(`${this.name} is unreachable`); this.calls.push(call); }
  private summary(id: string): RecordingSummary {
    const rec = this.recs.get(id)!;
    const text = [...rec.parts.keys()].sort((a, b) => a - b).map((seq) => `p${seq}`).join(" ");
    return { id, createdAt: 1, state: rec.state, text, seconds: rec.parts.size, pending: 0, source: "composer" };
  }
  private settle(id: string) {
    const rec = this.recs.get(id)!;
    if (!this.hold && rec.state === "transcribing" && rec.total !== null && rec.parts.size >= rec.total) rec.state = "done";
    const event = this.summary(id);
    for (const listener of this.listeners) listener({ id, state: event.state, text: event.text, pending: event.pending });
  }
  readonly starts: { id: string; stampedAt?: number; ageMs?: number }[] = [];
  async start(input: { id: string; stampedAt?: number; ageMs?: number }) { const { id } = input; this.starts.push(input); this.check("start"); if (!this.recs.has(id)) this.recs.set(id, { parts: new Map(), total: null, state: "recording", inserted: false }); return this.summary(id); }
  async chunk({ id, seq, pcm }: { id: string; seq: number; pcm: string }) { this.check(`chunk ${seq}`); this.recs.get(id)!.parts.set(seq, pcm); this.settle(id); return { seq }; }
  readonly finishes: object[] = [];
  async finish(input: { id: string; total: number; intent?: "send" | "edit"; target?: string }) { const { id, total } = input; this.finishes.push(input); this.check(`finish ${total}`); const rec = this.recs.get(id)!; rec.total = total; rec.state = "transcribing"; this.settle(id); return this.summary(id); }
  async cancel({ id }: { id: string }) { this.check("cancel"); this.recs.get(id)!.state = "cancelled"; return this.summary(id); }
  async retry({ id }: { id: string }) { this.check("retry"); this.recs.get(id)!.state = "transcribing"; this.settle(id); return this.summary(id); }
  async inserted({ id }: { id: string }) { this.check("inserted"); this.recs.get(id)!.inserted = true; return this.summary(id); }
  async warm() { this.check("warm"); return { ok: true, problem: null }; }
  async get({ id }: { id: string }) { this.check("get"); return { recording: this.recs.has(id) ? this.summary(id) : null }; }
  async list() { this.check("list"); return { recordings: [...this.recs.keys()].map((id) => this.summary(id)) }; }
  async remove({ id }: { id: string }) { this.check("remove"); this.recs.delete(id); return { ok: true }; }
  async wav({ id }: { id: string }) { this.check("wav"); return { wav: "", name: `${this.name}-${id}.wav` }; }
  async status() { this.check("status"); return { state: "unloaded", model: this.model, problem: this.model ? null : "No local speech model" }; }
}

type Scope = Record<symbol, unknown>;

/** The message box's copy (on dev-box) with a real session, and optionally the Mac's copy in the registry. */
function rig(options: { setting?: TranscribeOn; scope?: Scope; registryScope?: Scope; withMac?: boolean; desktop?: DesktopHost | null } = {}) {
  const scope = options.scope ?? ({} as Scope);
  const box = new FakeHost("dev-box");
  const mac = new FakeHost("mac");
  const leave = options.withMac === false ? () => undefined : registerCopy({ device: MAC, engine: mac }, options.registryScope ?? scope);
  const desktop = options.desktop === undefined ? DESKTOP : options.desktop;
  const inserted: string[] = [];
  let session: DictationSession;
  const router = new Router({
    host: () => box,
    hostLabel: () => "dev-box",
    choose: () => chooseWhere({ setting: options.setting ?? "auto", copy: findThisDevice(desktop, scope), hostIsThisDevice: false, hostLabel: "dev-box", desktop }),
    isRegistered: (copy) => isRegistered(copy, scope),
    onCopiesChange: (listener) => onCopiesChange(listener, scope),
    emit: (event) => session.apply(event),
    pollMs: 5,
    moveBackoffMs: () => 5,
  });
  // The host's own events reach the session through Paseo's subscription (mic.tsx <Watch>) while it's on the host.
  box.listeners.add((event) => { if (!router.where(event.id).onDevice) session.apply(event); });
  let feed: ((samples: Float32Array, rate: number) => void) | null = null;
  session = new DictationSession({
    api: router,
    host: "dev-box",
    newId: () => "rec123456",
    uploadBackoffMs: () => 1,
    async openMic(onAudio) { feed = onAudio; return { stop() { feed = null; } }; },
    mirror: { async put() {}, async drop() {} },
    insert(value) { inserted.push(value); return true; },
  });
  const speak = (seconds: number) => {
    const rate = 16_000;
    const samples = new Float32Array(rate * seconds);
    for (let i = 0; i < samples.length; i++) samples[i] = 0.3 * Math.sin(i / 7);
    for (let i = 0; i < samples.length; i += 4096) feed!(samples.subarray(i, i + 4096), rate);
  };
  return { box, mac, router, session, inserted, speak, leave, scope };
}

describe("transcribing on this device", () => {
  test("the rendezvous: register, find by this computer's built-in host, unregister on cleanup", () => {
    const scope = {} as Scope;
    const seen: number[] = [];
    const stop = onCopiesChange(() => seen.push(1), scope);
    const leave = registerCopy({ device: MAC, engine: new FakeHost("mac") }, scope);
    registerCopy({ device: BOX, engine: new FakeHost("dev-box") }, scope);
    const found = findThisDevice(DESKTOP, scope);
    assert.equal(found?.device.hostname, "alice-laptop");
    assert.equal(found?.version, RENDEZVOUS_VERSION);
    leave();
    assert.equal(findThisDevice(DESKTOP, scope), null);
    assert.equal(seen.length, 3);
    stop();
  });

  test("a copy with another handshake version counts as not available", () => {
    const scope = {} as Scope;
    registerCopy({ device: MAC, engine: new FakeHost("mac") }, scope);
    const registry = scope[Symbol.for("paseo-dictation.rendezvous")] as { copies: Set<RegisteredCopy> };
    for (const copy of registry.copies) copy.version = RENDEZVOUS_VERSION + 1;
    assert.equal(findThisDevice(DESKTOP, scope), null);
  });

  test("a registry of another shape is left alone and nothing is found", () => {
    const scope = { [Symbol.for("paseo-dictation.rendezvous")]: { shape: 99 } } as Scope;
    registerCopy({ device: MAC, engine: new FakeHost("mac") }, scope);
    assert.equal(findThisDevice(DESKTOP, scope), null);
  });

  test("this-device proof: the same home on another machine is not this device", () => {
    assert.equal(isThisDevice(MAC, DESKTOP), true, "home and parent process match");
    assert.equal(isThisDevice({ ...MAC, ppid: 1, pid: 2 }, DESKTOP), true, "home and machine name match");
    assert.equal(isThisDevice({ ...MAC, ppid: 1, pid: 2, hostname: "build-01" }, DESKTOP), false, "same path, other machine");
    assert.equal(isThisDevice(BOX, DESKTOP), false);
  });

  test("Auto, This Mac and Host pick as the setting says, in plain words when they can't", async () => {
    const ready = { version: RENDEZVOUS_VERSION, device: MAC, engine: new FakeHost("mac") };
    const base = { hostIsThisDevice: false, hostLabel: "dev-box", desktop: DESKTOP };
    assert.equal((await chooseWhere({ ...base, setting: "auto", copy: ready })).where, "device");
    assert.equal((await chooseWhere({ ...base, setting: "this-device", copy: ready })).where, "device");
    assert.deepEqual(await chooseWhere({ ...base, setting: "host", copy: ready }), { where: "host", copy: null, note: null });
    assert.deepEqual(await chooseWhere({ ...base, setting: "auto", copy: ready, hostIsThisDevice: true }), { where: "host", copy: null, note: null });

    const noModel = { ...ready, engine: Object.assign(new FakeHost("mac"), { model: null }) };
    assert.deepEqual(await chooseWhere({ ...base, setting: "auto", copy: noModel }), { where: "host", copy: null, note: null }, "Auto falls back quietly");
    assert.equal((await chooseWhere({ ...base, setting: "this-device", copy: noModel })).note, "This Mac has no speech model ready, so this runs on dev-box.");
    assert.equal((await chooseWhere({ ...base, setting: "this-device", copy: null })).note, "Dictation isn't installed in your Mac's Paseo, so this runs on dev-box.");
    const down = { ...ready, engine: Object.assign(new FakeHost("mac"), { down: true }) };
    assert.equal((await chooseWhere({ ...base, setting: "this-device", copy: down })).note, "This Mac didn't answer, so this runs on dev-box.");
    assert.deepEqual(await chooseWhere({ ...base, setting: "this-device", copy: null, desktop: null }), { where: "host", copy: null, note: null }, "no desktop app: never a word about a Mac");
  });

  test("a recording on this Mac: every part goes to the Mac, the text comes back and goes in the box", async () => {
    const r = rig();
    await r.session.start();
    assert.equal(r.router.where("rec123456").onDevice, true);
    assert.equal(r.router.where("rec123456").label, "this Mac");
    r.speak(23);
    await r.session.stop();
    await until(() => r.inserted.length === 1, "text inserted");
    assert.equal(r.inserted[0], "p0 p1 p2");
    assert.deepEqual(r.mac.calls.filter((call) => /^(start|chunk|finish)/.test(call)), ["start", "chunk 0", "chunk 1", "chunk 2", "finish 3"]);
    assert.deepEqual(r.box.calls, [], "the host wasn't used");
    await until(() => r.mac.recs.get("rec123456")!.inserted, "marked inserted on the Mac");
  });

  test("the Mac copy vanishes mid-recording: the rest finishes on the host with every part, nothing lost", async () => {
    const r = rig();
    await r.session.start();
    r.speak(11);
    await until(() => r.mac.calls.includes("chunk 0"), "first part on the Mac");
    r.leave(); // a reload, sleep or uninstall removes the Mac's copy
    await until(() => r.router.where("rec123456").onDevice === false, "moved");
    assert.equal(r.router.where("rec123456").note, "Your Mac went away, so this finishes on dev-box.");
    r.speak(12);
    await r.session.stop();
    await until(() => r.inserted.length === 1, "text inserted");
    assert.equal(r.inserted[0], "p0 p1 p2", "the host has every part, including the one sent to the Mac");
    assert.deepEqual([...r.box.recs.get("rec123456")!.parts.keys()].sort(), [0, 1, 2]);
    assert.ok(r.mac.recs.get("rec123456")!.parts.has(0), "the Mac keeps what it had (retryable there)");
  });

  test("the Mac copy vanishes while transcribing: the host takes the whole recording and finishes it", async () => {
    const r = rig();
    // The Mac never finishes on its own here: it stops answering right after Done.
    r.mac.hold = true;
    await r.session.start();
    r.speak(21);
    const stopping = r.session.stop();
    await until(() => r.mac.calls.some((call) => call.startsWith("finish")), "finish sent to the Mac");
    r.mac.down = true;
    r.leave();
    await stopping;
    await until(() => r.inserted.length === 1, "text inserted from the host");
    assert.equal(r.inserted[0], "p0 p1 p2");
    assert.ok(r.box.calls.includes("finish 3"));
  });

  test("after a move, the leftover on the Mac is cancelled once the host is done, so the 24 h cleanup deletes it", async () => {
    const r = rig();
    await r.session.start();
    r.speak(11);
    await until(() => r.mac.calls.includes("chunk 0"), "first part on the Mac");
    r.leave();
    r.speak(3);
    await r.session.stop();
    await until(() => r.inserted.length === 1, "text inserted");
    await until(() => r.box.recs.get("rec123456")!.inserted, "marked inserted on the host");
    // The Mac's copy comes back; Settings merges both lists and cleans up (client/settings.tsx).
    registerCopy({ device: MAC, engine: r.mac }, r.scope);
    const host = (await r.box.list()).recordings.map((rec) => ({ ...rec, ...(r.box.recs.get(rec.id)!.inserted ? { insertedAt: 2 } : {}) }));
    const leftovers = movedLeftovers(host, (await r.mac.list()).recordings);
    assert.deepEqual(leftovers, ["rec123456"]);
    for (const id of leftovers) await r.mac.cancel({ id });
    assert.equal(r.mac.recs.get("rec123456")!.state, "cancelled");
    assert.deepEqual(movedLeftovers(host, (await r.mac.list()).recordings), [], "nothing left to cancel");
  });

  test("leftovers: only when the host finished it, never a recording that lives only on the Mac or is still going", () => {
    const rec = (id: string, patch: Partial<RecordingSummary> = {}): RecordingSummary => ({ id, createdAt: 1, state: "recording", text: "", seconds: 1, pending: 0, source: "composer", ...patch });
    const host = [rec("moved1", { state: "done" }), rec("moved2", { state: "transcribing" }), rec("moved3", { state: "failed", insertedAt: 5 })];
    const mac = [rec("moved1"), rec("moved2"), rec("moved3", { state: "failed" }), rec("maconly", { state: "failed" }), rec("moved1x", { state: "cancelled" })];
    assert.deepEqual(movedLeftovers(host, mac), ["moved1", "moved3"]);
    assert.deepEqual(movedLeftovers(host, [rec("moved1", { state: "done", insertedAt: 3 })]), [], "a Mac recording whose own text was used is left alone");
  });

  test("no Mac copy possible (a phone, a plain browser): every setting runs on the host with no note about a Mac", async () => {
    const base = { copy: null, hostIsThisDevice: false, hostLabel: "dev-box", desktop: null };
    for (const setting of ["auto", "host", "this-device"] as const) assert.deepEqual(await chooseWhere({ ...base, setting }), { where: "host", copy: null, note: null }, setting);
    // End to end: a phone or browser without the desktop app, nothing registered.
    for (const [setting, note] of [["auto", null], ["host", null], ["this-device", null]] as const) {
      const r = rig({ setting, desktop: null, withMac: false });
      await r.session.start();
      assert.deepEqual(r.router.where("rec123456"), { onDevice: false, label: "dev-box", note }, setting);
      r.speak(3);
      await r.session.stop();
      await until(() => r.inserted.length === 1, "text inserted");
      assert.equal(r.router.where("rec123456").note, null);
    }
    // Auto on the desktop app whose Mac has no Dictation: also silent.
    const r = rig({ setting: "auto", withMac: false });
    await r.session.start();
    assert.equal(r.router.where("rec123456").note, null);
    await r.session.cancel();
  });

  test("a moved recording is finished on the host with the same Send or Edit and target", async () => {
    const r = rig();
    r.mac.hold = true;
    await r.session.start();
    r.speak(3);
    await until(() => r.mac.calls.includes("start"), "started on the Mac");
    await r.router.finish({ id: "rec123456", total: 0, intent: "send", target: "agent-7" });
    r.mac.down = true;
    r.leave();
    await until(() => r.box.finishes.length === 1, "finished on the host");
    assert.deepEqual(r.box.finishes[0], { id: "rec123456", total: 0, intent: "send", target: "agent-7" });
    await r.session.cancel();
  });

  test("a move keeps its place: the host gets the same stamp and how long ago it started", async () => {
    const r = rig();
    await r.session.start();
    r.speak(11);
    await until(() => r.mac.calls.includes("chunk 0"), "first part on the Mac");
    const stamp = r.mac.starts[0]!.stampedAt!;
    assert.equal(typeof stamp, "number");
    r.leave();
    await until(() => r.box.starts.length === 1, "the host took it");
    assert.equal(r.box.starts[0]!.stampedAt, stamp);
    assert.ok(r.box.starts[0]!.ageMs! >= 0 && r.box.starts[0]!.ageMs! < 60_000);
    await r.session.stop();
    await until(() => r.inserted.length === 1, "text inserted");
    r.router.dispose();
  });

  test("a Mac copy that stops answering (still registered) also moves to the host", async () => {
    const r = rig();
    await r.session.start();
    r.speak(11);
    await until(() => r.mac.calls.includes("chunk 0"), "first part on the Mac");
    r.mac.down = true;
    r.speak(10);
    await r.session.stop();
    await until(() => r.inserted.length === 1, "text inserted");
    assert.equal(r.inserted[0], "p0 p1 p2");
  });

  test("if Paseo ever isolates plugin realms, nothing is found: it runs on the host and the bar says so", async () => {
    // The Mac's copy registers in its own realm; the message box's copy looks in another.
    const otherRealm = createContext({});
    const otherGlobal = runInContext("globalThis", otherRealm) as Scope;
    const r = rig({ setting: "this-device", registryScope: otherGlobal });
    assert.ok(findThisDevice(DESKTOP, otherGlobal), "registered over there");
    await r.session.start();
    const where = r.router.where("rec123456");
    assert.equal(where.onDevice, false);
    assert.equal(where.label, "dev-box");
    assert.equal(where.note, "Dictation isn't installed in your Mac's Paseo, so this runs on dev-box.");
    r.speak(3);
    await r.session.stop();
    await until(() => r.inserted.length === 1, "text inserted");
    assert.deepEqual(r.mac.calls, []);
  });

  test("Retry and Download go to the copy that holds the recording", async () => {
    const r = rig();
    await r.session.start();
    r.speak(3);
    await r.session.stop();
    await until(() => r.inserted.length === 1, "text inserted");
    // Closed recordings fall back to the host; an open one on the Mac asks the Mac.
    const s = rig();
    await s.session.start();
    assert.equal((await s.router.wav({ id: "rec123456" })).name, "mac-rec123456.wav");
    await s.session.cancel();
    assert.ok(s.mac.calls.includes("cancel"));
  });

  test("the message box reads the saved Transcribe on: This Mac and dev-box only are kept, not read as Auto", async () => {
    // Paseo's server parses every RPC input against its contract (plugin/src/rpc.ts), so a call without `{}` is refused.
    const asPaseo = (saved: TranscribeOn) => async (input: unknown) => { transcribeOnGetRpc.input.parse(input); return { transcribeOn: saved }; };
    for (const saved of ["auto", "this-device", "host"] as const) assert.equal(await savedSetting(asPaseo(saved) as never), saved);
    assert.equal(await savedSetting(null), "auto");
    assert.equal(await savedSetting(async () => { throw new Error("offline"); }), "auto");
  });

  test("Transcribe on is saved on the host, and an agent can read and change it", async () => {
    const home = await mkdtemp(join(tmpdir(), "dictation-where-"));
    const service = new DictationService({ home, serveSocket: false, engine: { transcribe: async () => "" } });
    try {
      assert.equal(await service.transcribeOn(), "auto");
      const tool = dictationTools(service).find((candidate) => candidate.name === "dictation_transcribe_on")!;
      const run = (input: object) => (tool as unknown as { execute(input: object): Promise<{ text: string; structuredContent: { transcribeOn: string } }> }).execute(input);
      assert.equal((await run({})).structuredContent.transcribeOn, "auto");
      assert.equal((await run({ set: "this-device" })).text, "Transcribe on: the user's own computer (this host when it can't) (saved).");
      assert.equal(await service.transcribeOn(), "this-device");
      assert.equal(await new DictationService({ home, serveSocket: false, engine: { transcribe: async () => "" } }).transcribeOn(), "this-device", "kept on disk");
      const device = service.device();
      assert.equal(device.home, home);
      assert.equal(device.ppid, process.ppid);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("the settings file keeps keys it doesn't know, merges concurrent updates, and never overwrites a broken file", async () => {
    const home = await mkdtemp(join(tmpdir(), "dictation-settings-"));
    const path = join(home, "dictation", "settings.json");
    try {
      const file = new SettingsFile(path);
      assert.deepEqual(await file.read(), {});
      await file.update({ model: "whisper-turbo", language: { primary: "he", also: ["en"] } });
      const service = new DictationService({ home, serveSocket: false, engine: { transcribe: async () => "" } });
      await service.setTranscribeOn("host");
      assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { model: "whisper-turbo", language: { primary: "he", also: ["en"] }, transcribeOn: "host" }, "Transcribe on doesn't drop the others' keys");
      // Two callers at once: both keys land.
      await Promise.all([file.update({ buttons: ["send", "edit"] }), service.settings.update({ futureKey: 1 }), service.setTranscribeOn("auto")]);
      const merged = await new SettingsFile(path).read();
      assert.equal(merged.model, "whisper-turbo");
      assert.equal(merged.transcribeOn, "auto");
      assert.deepEqual(merged.buttons, ["send", "edit"]);
      assert.equal(merged.futureKey, 1);
      await file.update({ futureKey: undefined });
      assert.equal("futureKey" in (await file.read()), false, "undefined removes a key");
      assert.deepEqual((await readdir(join(home, "dictation"))).filter((name) => name.endsWith(".tmp")), [], "no temp files left");
      // A hand-edited, broken file is kept aside, not lost.
      await writeFile(path, "{ not json");
      assert.equal(await service.transcribeOn(), "auto");
      await service.setTranscribeOn("this-device");
      const names = await readdir(join(home, "dictation"));
      const aside = names.find((name) => name.startsWith("settings.json.unreadable-"));
      assert.ok(aside, "the broken file is kept");
      assert.equal(await readFile(join(home, "dictation", aside!), "utf8"), "{ not json");
      assert.equal(await service.transcribeOn(), "this-device");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
