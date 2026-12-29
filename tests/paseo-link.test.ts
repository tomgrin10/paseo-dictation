import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { createServer } from "node:net";
import { paseoDictationTools } from "../server/paseo-dictation-tools.ts";
import { DictationService } from "../server/service.ts";
import { PaseoLink, restorePatch, type ConfigApi, type SttSetting } from "../server/paseo-link.ts";

const PORT = 6790;
const OURS = `http://127.0.0.1:${PORT}/v1`;

/** Paseo's daemon config RPC, as far as features.dictation.stt goes: keys are write-only, null clears a field. */
function fakeDaemon(initial: Record<string, unknown> | undefined) {
  let stt = initial ? { ...initial } : undefined;
  const patches: Record<string, unknown>[] = [];
  const api: ConfigApi = {
    async get() {
      if (!stt) return { config: {} };
      const { apiKey, ...rest } = stt;
      const view = { ...rest, ...(rest.provider === "openai" ? { hasApiKey: Boolean(apiKey) } : {}) } as SttSetting;
      return { config: { features: { dictation: { stt: view } } } };
    },
    async patch(patch) {
      const next = patch.features.dictation.stt;
      patches.push(next);
      const base: Record<string, unknown> = stt && stt.provider === next.provider ? { ...stt } : {};
      for (const [key, value] of Object.entries(next)) {
        if (value === null) delete base[key];
        else base[key] = value;
      }
      stt = base;
    },
  };
  return { api, patches, raw: () => stt, set: (value: Record<string, unknown>) => { stt = value; } };
}

describe("Use for Paseo's dictation", () => {
  let dir: string;
  let listening = 0;
  let engineProblem: string | null = null;
  const make = (recheckMs = 0) => new PaseoLink({
    root: dir,
    port: PORT,
    engineProblem: async () => engineProblem,
    listen: async () => { listening++; return { port: PORT, baseUrl: OURS, close: async () => { listening--; } }; },
    recheckMs,
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dictation-link-"));
    listening = 0;
    engineProblem = null;
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  // Paseo 0.23 closes the API a call brings once that call returns. The switch kept using it: every re-check failed, and
  // stopping the plugin left Paseo's dictation pointing at a closed port.
  test("on Paseo 0.23 the re-check and the stop use the plugin's own API, not the call's", async () => {
    const daemon = fakeDaemon({ provider: "local", model: "m" });
    let closed = false;
    const call: ConfigApi = {
      get: async () => { if (closed) throw new Error("Daemon client closed"); return daemon.api.get(); },
      patch: async (patch) => { if (closed) throw new Error("Daemon client closed"); return daemon.api.patch(patch); },
    };
    const link = make();
    link.own = daemon.api;
    await link.load();
    assert.equal(link.engaged, false);
    await link.set(true, call);
    closed = true;
    assert.equal(link.engaged, true);
    link.offer(call);
    await link.stop();
    assert.deepEqual(daemon.raw(), { provider: "local", model: "m" });
  });

  test("on points Paseo's dictation here with the same model and language; off puts the previous one back", async () => {
    const daemon = fakeDaemon({ provider: "local", model: "parakeet-tdt-0.6b-v3-int8", language: "hebrew" });
    const link = make();
    await link.load();
    const on = await link.set(true, daemon.api);
    assert.equal(on.wanted, true);
    assert.equal(listening, 1);
    const raw = daemon.raw()!;
    assert.equal(raw.provider, "openai");
    assert.equal(raw.baseUrl, OURS);
    assert.equal(raw.model, "parakeet-tdt-0.6b-v3-int8");
    assert.equal(raw.language, "hebrew");
    assert.equal(raw.apiKey, (await readFile(join(dir, "endpoint.key"), "utf8")).trim());
    // While Paseo points here, the engine keeps running the model Paseo had.
    assert.equal(link.modelSetting((await daemon.api.get()).config.features!.dictation!.stt)?.model, "parakeet-tdt-0.6b-v3-int8");
    const off = await link.set(false, daemon.api);
    assert.equal(off.wanted, false);
    assert.deepEqual(daemon.raw(), { provider: "local", model: "parakeet-tdt-0.6b-v3-int8", language: "hebrew" });
    assert.equal(listening, 0);
  });

  test("Paseo with no dictation setting goes back to its local default", async () => {
    const daemon = fakeDaemon(undefined);
    const link = make();
    await link.load();
    await link.set(true, daemon.api);
    await link.set(false, daemon.api);
    assert.deepEqual(daemon.raw(), { provider: "local" });
  });

  test("refuses when Paseo uses a service with a saved key it couldn't put back, and changes nothing", async () => {
    const daemon = fakeDaemon({ provider: "openai", baseUrl: "http://speech.example/v1", apiKey: "secret" });
    const link = make();
    await link.load();
    await assert.rejects(link.set(true, daemon.api), /saved key/);
    assert.equal(daemon.patches.length, 0);
    assert.equal(link.status().wanted, false);
    assert.match(link.status().problem ?? "", /saved key/);
  });

  test("won't turn on while the engine can't run", async () => {
    engineProblem = "No local speech model is downloaded.";
    const daemon = fakeDaemon({ provider: "local" });
    const link = make();
    await link.load();
    await assert.rejects(link.set(true, daemon.api), /No local speech model/);
    assert.equal(daemon.patches.length, 0);
  });

  test("plugin stopped or disabled: Paseo's provider is restored, and the next start puts this back", async () => {
    const daemon = fakeDaemon({ provider: "local", model: "whisper-turbo" });
    const link = make();
    await link.load();
    await link.set(true, daemon.api);
    await link.stop();
    assert.deepEqual(daemon.raw(), { provider: "local", model: "whisper-turbo" });
    assert.equal(listening, 0);

    const next = make();
    await next.load();
    assert.equal(next.status().wanted, true);
    await next.reconcile(daemon.api);
    assert.equal(daemon.raw()!.baseUrl, OURS);
    // The previous provider is still Paseo's own, not ours.
    await next.set(false, daemon.api);
    assert.deepEqual(daemon.raw(), { provider: "local", model: "whisper-turbo" });
  });

  test("the engine fails to start: Paseo's provider is restored right away", async () => {
    const daemon = fakeDaemon({ provider: "local", model: "whisper-turbo" });
    const link = make();
    await link.load();
    await link.set(true, daemon.api);
    await link.engineDown("The speech model didn't load: bad file");
    assert.deepEqual(daemon.raw(), { provider: "local", model: "whisper-turbo" });
    assert.equal(listening, 0);
    assert.match(link.status().problem ?? "", /didn't load/);
    assert.equal(link.status().active, false);
  });

  test("a crash with no cleanup: the next start restores when the engine can't run", async () => {
    const daemon = fakeDaemon({ provider: "local", model: "whisper-turbo" });
    const crashed = make();
    await crashed.load();
    await crashed.set(true, daemon.api);
    // No stop(): the process died. Paseo still points here.
    assert.equal(daemon.raw()!.baseUrl, OURS);

    listening = 0;
    engineProblem = "Whisper Turbo isn't downloaded yet.";
    const next = make();
    await next.load();
    assert.equal(listening, 1, "listens at once so Paseo gets a fast answer, not a refused connection");
    next.offer(daemon.api); // the first handler call after the restart
    await next.reconcile(daemon.api);
    assert.deepEqual(daemon.raw(), { provider: "local", model: "whisper-turbo" });
    assert.equal(listening, 0);
  });

  test("a crash with no cleanup: the next start keeps it on when the engine can run", async () => {
    const daemon = fakeDaemon({ provider: "local" });
    const crashed = make();
    await crashed.load();
    await crashed.set(true, daemon.api);
    const patches = daemon.patches.length;
    listening = 0;
    const next = make();
    await next.load();
    await next.reconcile(daemon.api);
    assert.equal(daemon.patches.length, patches, "no needless config writes");
    assert.equal(daemon.raw()!.baseUrl, OURS);
    assert.equal(listening, 1);
    assert.equal(next.status().active, true);
  });

  test("a provider picked in Paseo's settings while on wins: nothing is overwritten, the switch goes off", async () => {
    const daemon = fakeDaemon({ provider: "local" });
    const link = make();
    await link.load();
    await link.set(true, daemon.api);
    daemon.set({ provider: "local", model: "whisper-base" });
    await link.reconcile(daemon.api);
    assert.deepEqual(daemon.raw(), { provider: "local", model: "whisper-base" });
    assert.equal(link.status().wanted, false);
    await link.stop();
    assert.deepEqual(daemon.raw(), { provider: "local", model: "whisper-base" });
  });

  test("offer re-checks at most once per interval", async () => {
    const daemon = fakeDaemon({ provider: "local" });
    let gets = 0;
    const counted: ConfigApi = { get: () => { gets++; return daemon.api.get(); }, patch: daemon.api.patch };
    const link = make(60_000);
    await link.load();
    link.offer(counted);
    link.offer(counted);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(gets, 1);
  });

  test("restore patches clear what we set", () => {
    assert.deepEqual(restorePatch({ provider: "openai", baseUrl: "http://x/v1", hasApiKey: false }), { provider: "openai", baseUrl: "http://x/v1", apiKey: null, model: null, language: null });
    assert.deepEqual(restorePatch(null), { provider: "local", model: null, language: null });
  });

  test("the agent tool plans first, changes only with the plan's id, and every change is audited", async () => {
    const daemon = fakeDaemon({ provider: "local" });
    const link = make();
    await link.load();
    const [tool] = paseoDictationTools(link);
    const context = { agent: { id: "agent-1" }, paseo: { config: daemon.api } } as never;
    const plan = await tool.execute({ on: true }, context) as { text: string; structuredContent: { planId: string } };
    assert.match(plan.text, /phone apps too/);
    assert.equal(daemon.patches.length, 0);
    const wrong = await tool.execute({ on: false, planId: plan.structuredContent.planId }, context) as { isError?: boolean };
    assert.equal(wrong.isError, true);
    const again = await tool.execute({ on: true }, context) as { structuredContent: { planId: string } };
    const done = await tool.execute({ on: true, planId: again.structuredContent.planId }, context) as { text: string };
    assert.match(done.text, /^On/);
    assert.equal(daemon.raw()!.baseUrl, OURS);
    const reused = await tool.execute({ on: true, planId: again.structuredContent.planId }, context) as { isError?: boolean };
    assert.equal(reused.isError, true);
    const audit = (await readFile(join(dir, "audit.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(audit.map((entry) => [entry.action, entry.by]), [["on", "agent agent-1"]]);
    await link.stop();
  });

  test("in the service: the endpoint's engine check lets go of Paseo's dictation when the engine can't start, and stop restores", async () => {
    const free = createServer();
    await new Promise<void>((resolve) => free.listen(0, "127.0.0.1", () => resolve()));
    const port = (free.address() as { port: number }).port;
    await new Promise<void>((resolve) => free.close(() => resolve()));
    let state: "ready" | "failed" = "ready";
    const engine = {
      transcribe: async () => "hi",
      status: async () => ({ state, model: "Whisper Turbo", pid: null, rssBytes: null, loadMs: null, lastMs: null, problem: state === "failed" ? "The speech model didn't load: bad file" : null }),
      warm: async () => { if (state === "failed") throw new Error("The speech model didn't load: bad file"); },
      unload: () => undefined,
    };
    const service = new DictationService({ home: dir, engine, serveSocket: false, port });
    await service.start();
    const daemon = fakeDaemon({ provider: "local", model: "whisper-turbo" });
    await service.link.set(true, daemon.api);
    assert.equal(daemon.raw()!.baseUrl, `http://127.0.0.1:${port}/v1`);
    state = "failed";
    assert.match((await service.servable()) ?? "", /didn't load/);
    for (let i = 0; i < 100 && daemon.raw()!.provider !== "local"; i++) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(daemon.raw(), { provider: "local", model: "whisper-turbo" });

    state = "ready";
    await service.link.reconcile(daemon.api);
    assert.equal(daemon.raw()!.provider, "openai");
    await service.stop();
    assert.deepEqual(daemon.raw(), { provider: "local", model: "whisper-turbo" });
  });
});
