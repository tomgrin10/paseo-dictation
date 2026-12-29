import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Runs the real server entry against a stand-in for Paseo's plugin context, as Paseo does at install.
test("the server entry registers every RPC, answers through the wrapper, and cleans up", { timeout: 30_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), "dictation-entry-"));
  const free = createServer();
  await new Promise<void>((resolve) => free.listen(0, "127.0.0.1", () => resolve()));
  const port = (free.address() as { port: number }).port;
  await new Promise<void>((resolve) => free.close(() => resolve()));
  process.env.PASEO_HOME = home;
  process.env.PASEO_DICTATION_PORT = String(port);
  const handlers = new Map<string, (input: unknown, context: unknown) => unknown>();
  const hooks: string[] = [];
  const server = {
    handle: (contract: { name: string }, handler: (input: unknown, context: unknown) => unknown) => {
      assert.ok(!handlers.has(contract.name), `${contract.name} registered twice`);
      handlers.set(contract.name, handler);
    },
    addHook: (name: string) => { hooks.push(name); return () => undefined; },
  };
  const { default: contribute } = await import("../index.server.ts");
  const cleanup = contribute(server as never);
  const contracts = [...Object.values(await import("../shared/contracts.ts")), ...Object.values(await import("../shared/paseo-dictation.ts"))]
    .filter((value): value is { name: string } => typeof value === "object" && value !== null && typeof (value as { name?: unknown }).name === "string");
  for (const contract of contracts) assert.ok(handlers.has(contract.name), `no handler for ${contract.name}`);
  assert.deepEqual(hooks, ["agent.open.before"]);
  let gets = 0;
  const paseo = { config: { get: async () => { gets++; return { config: { features: { dictation: { stt: { provider: "local" } } } } }; }, patch: async () => undefined } };
  const status = await handlers.get("dictation.paseo_link.status")!({}, { paseo }) as { wanted: boolean };
  assert.equal(status.wanted, false);
  for (let i = 0; i < 100 && gets === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(gets >= 1, "a call offers the Paseo API for the re-check");
  await cleanup();
  await rm(home, { recursive: true, force: true });
});

test("the queue watch sends the line and the settings first, then the settings whenever they change", { timeout: 30_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), "dictation-entry-"));
  process.env.PASEO_HOME = home;
  const handlers = new Map<string, (input: unknown, context: unknown) => unknown>();
  let ownGets = 0;
  const stt = { config: { features: { dictation: { stt: { provider: "local" } } } } };
  const server = {
    handle: (contract: { name: string }, handler: (input: unknown, context: unknown) => unknown) => { handlers.set(contract.name, handler); },
    addHook: () => () => undefined,
    // Paseo 0.23: the plugin's own API, beside the ones calls bring.
    paseo: { config: { get: async () => { ownGets++; return stt; }, patch: async () => undefined } },
  };
  const { default: contribute } = await import("../index.server.ts");
  const cleanup = contribute(server as never);
  const context = { paseo: { config: { get: async () => { throw new Error("Daemon client closed"); }, patch: async () => undefined } } };
  type Sent = { items: unknown[]; settings?: { mainAction: string } };
  const windows: Sent[][] = [[], []];
  const stops = await Promise.all(windows.map((sent) => handlers.get("dictation.queue-watch")!({}, { ...context, push: async (event: Sent) => { sent.push(event); } }) as Promise<() => void>));
  for (const sent of windows) assert.equal(sent[0]?.settings?.mainAction, "send");
  await handlers.get("dictation.settings.set")!({ mainAction: "edit" }, context);
  for (const sent of windows) assert.deepEqual(sent.slice(1).map((event) => event.settings?.mainAction), ["edit"], "every window, whoever changed it");
  await handlers.get("dictation.settings.set")!({ mainAction: "edit" }, context);
  for (const sent of windows) assert.equal(sent.length, 2, "nothing changed, nothing sent");
  stops[0]!();
  await handlers.get("dictation.settings.set")!({ mainAction: "send" }, context);
  assert.deepEqual(windows.map((sent) => sent.length), [2, 3], "a closed watch gets nothing more");
  stops[1]!();
  // Re-checked at start with the plugin's own API (the test's timeout ends this wait).
  while (ownGets === 0) await new Promise((r) => setTimeout(r, 5));
  await cleanup();
  await rm(home, { recursive: true, force: true });
});
