import { strict as assert } from "node:assert";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fakeCloud, type FakeCloud } from "../server/dictation-core/fake-cloud.ts";
import { transcribe } from "../server/endpoint.ts";
import { DictationService } from "../server/service.ts";
import { dictationTools } from "../server/tools.ts";

// Invented, never a real key.
const KEY = "sk-invented-key-7f3a9c";
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
async function until(check: () => boolean, label: string) {
  for (let i = 0; i < 2000; i++) { if (check()) return; await tick(); }
  throw new Error(`timed out waiting for ${label}`);
}

let home: string;
let cloud: FakeCloud;
let service: DictationService;
let localCalls: number;
const logs: string[] = [];
const make = () => new DictationService({
  home, serveSocket: false, providers: [cloud], log: (line) => logs.push(line),
  engine: { transcribe: async (pcm) => { localCalls++; return `local${pcm[0]}`; } },
});
type Run = { execute(input: object, context?: object): Promise<{ text: string; structuredContent: unknown }> };
const tool = (name: string) => dictationTools(service).find((candidate) => candidate.name === name) as unknown as Run;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "dictation-cloud-service-"));
  cloud = fakeCloud();
  localCalls = 0;
  logs.length = 0;
  service = make();
  await service.start();
});
afterEach(async () => {
  await service.stop();
  await rm(home, { recursive: true, force: true });
});

/** Every file under the plugin's folder except the key file itself, as one string. */
async function everythingButTheKey(): Promise<string> {
  const out: string[] = [];
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (!path.endsWith(".key")) out.push(await readFile(path, "utf8").catch(() => ""));
    }
  };
  await walk(join(home, "dictation"));
  return out.join("\n");
}

describe("the cloud engine's key", () => {
  test("stored 0600 on the server, never in settings, status, the audit log or the logs", async () => {
    const settings = await service.setCloudKey("fake", KEY, "settings");
    assert.deepEqual(settings.cloud, { providers: [{ id: "fake", label: "Invented Cloud", languages: ["auto", "en", "he", "he+en"] }], provider: "fake", hasKey: true, check: { ok: true, message: "Key works." }, terms: [], cap: null, engine: null, isDefault: true, active: true });
    const file = join(home, "dictation", "cloud", "fake.key");
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(join(home, "dictation", "cloud"))).mode & 0o777, 0o700);
    assert.equal((await readFile(file, "utf8")).trim(), KEY);
    const seen = JSON.stringify([settings, service.dictationSettings(), await service.status()]) + (await everythingButTheKey()) + logs.join("\n");
    assert.ok(!seen.includes(KEY), "the key leaked");
    assert.match(await readFile(join(home, "dictation", "audit.jsonl"), "utf8"), /"what":"cloud-key","provider":"fake","key":"set"/);
  });

  test("with a key the cloud engine is the default, with the person's language; clearing it goes back to local", async () => {
    await service.setDictationSettings({ language: "he" });
    await service.setCloudKey("fake", KEY, "settings");
    const rec = await service.core.start({ id: "svc-cloud-1" });
    await service.core.addChunk(rec.id, 0, new Uint8Array(3200).fill(1));
    await service.core.finish(rec.id, 1);
    await until(() => service.core.get(rec.id)!.state === "done", "done");
    assert.equal(service.core.get(rec.id)!.text, "kettle");
    assert.equal(localCalls, 0);
    assert.equal(cloud.opened[0]!.key, KEY);
    assert.equal(cloud.opened[0]!.language, "he");
    assert.equal((await service.warm()).ok, true, "the mic press doesn't load the local model");

    const cleared = await service.setCloudKey("fake", null, "settings");
    assert.equal(cleared.cloud.hasKey, false);
    const next = await service.core.start({ id: "svc-cloud-2" });
    await service.core.addChunk(next.id, 0, new Uint8Array(3200).fill(2));
    await service.core.finish(next.id, 1);
    await until(() => service.core.get(next.id)!.state === "done", "done locally");
    assert.equal(service.core.get(next.id)!.text, "local2");
    assert.equal(cloud.opened.length, 1);
  });

  test("an unknown provider or a key with a line break is refused, and the refusal never repeats the key", async () => {
    await assert.rejects(service.setCloudKey("nobody", KEY, "settings"), (error: Error) => !error.message.includes(KEY));
    await assert.rejects(service.setCloudKey("fake", `${KEY}\nsecond`, "settings"), (error: Error) => !error.message.includes(KEY));
  });

  test("agent parity: dictation_settings sets it from a key file and never echoes it", async () => {
    const keyFile = join(home, "invented.key");
    await writeFile(keyFile, `${KEY}\n`, { mode: 0o600 });
    const result = await tool("dictation_settings").execute({ cloudProvider: "fake", cloudKeyFile: keyFile }, { agent: { id: "agent-1" } });
    assert.ok(!JSON.stringify(result).includes(KEY), "the tool echoed the key");
    assert.match(result.text, /Cloud engine: Invented Cloud \(key saved, not shown\)/);
    assert.equal(service.dictationSettings().cloud.hasKey, true);
    const missing = await tool("dictation_settings").execute({ cloudProvider: "fake", cloudKeyFile: join(home, "nope.key") }).catch((error: Error) => error);
    assert.ok(missing instanceof Error && !missing.message.includes(KEY));
    const cleared = await tool("dictation_settings").execute({ cloudProvider: "fake", cloudKeyClear: true });
    assert.match(cleared.text, /Cloud engine: none/);
    assert.match(await readFile(join(home, "dictation", "audit.jsonl"), "utf8"), /"key":"cleared","by":"agent unknown"/);
  });

  test("Use for Paseo's dictation (the endpoint) goes through the cloud engine too", async () => {
    await service.setCloudKey("fake", KEY, "settings");
    const pcm = new Uint8Array(32_000).fill(3);
    assert.deepEqual(await transcribe(service.core, pcm), { text: "velvet" });
    assert.equal(localCalls, 0);
    assert.equal(await service.servable(), null, "a broken local model doesn't refuse the endpoint while the cloud engine is set");
  });
});

describe("the cloud providers", () => {
  test("Soniox is the one real provider (Q300); the invented stand-in only with PASEO_DICTATION_FAKE_CLOUD=1", async () => {
    const { cloudProviders } = await import("../server/cloud-providers.ts");
    assert.deepEqual(cloudProviders({}).map((provider) => provider.id), ["soniox"]);
    assert.deepEqual(cloudProviders({ PASEO_DICTATION_FAKE_CLOUD: "1" }).map((provider) => provider.id), ["soniox", "fake"]);
    assert.deepEqual(cloudProviders({ PASEO_DICTATION_FAKE_CLOUD: "yes" }).map((provider) => provider.id), ["soniox"]);
    assert.equal(cloudProviders({ PASEO_DICTATION_FAKE_CLOUD: "staged" })[1]!.staged, true);
  });
});

describe("no adapter, no cloud anywhere (ships dark)", () => {
  test("settings, status, the tools and Settings' row show nothing about a cloud; a stray cloud field hears why", async () => {
    const dark = new DictationService({ home: await mkdtemp(join(tmpdir(), "dictation-dark-")), serveSocket: false, providers: [], engine: { transcribe: async (pcm) => `local${pcm[0]}` } });
    await dark.start();
    try {
      const settings = dark.dictationSettings();
      assert.equal("cloud" in settings, false);
      assert.equal("cloud" in (await dark.status()), false);
      const { cloudKeyProvider } = await import("../client/choices.ts");
      assert.equal(cloudKeyProvider(settings), null, "no key row in Settings");
      const tools = dictationTools(dark);
      for (const candidate of tools) {
        const shape = JSON.stringify({ description: candidate.description, input: Object.keys((candidate as unknown as { input: { shape: object } }).input.shape ?? {}) });
        assert.doesNotMatch(shape, /cloud/i, `${candidate.name} mentions a cloud`);
      }
      const settingsTool = tools.find((candidate) => candidate.name === "dictation_settings") as unknown as Run;
      const result = await settingsTool.execute({});
      assert.doesNotMatch(JSON.stringify(result), /cloud/i);
      await assert.rejects(settingsTool.execute({ cloudProvider: "fake", cloudKeyFile: "/nowhere.key" }), /No cloud speech provider is available yet/);
      // The bar: a recording runs locally with no note.
      const rec = await dark.core.start({ id: "dark-rec-1" });
      await dark.core.addChunk(rec.id, 0, new Uint8Array(3200).fill(4));
      await dark.core.finish(rec.id, 1);
      await until(() => dark.core.get(rec.id)!.state === "done", "done");
      assert.equal(dark.core.get(rec.id)!.text, "local4");
      assert.doesNotMatch(JSON.stringify(dark.list()), /cloud|note/i);
    } finally {
      await dark.stop();
    }
  });

  test("with a provider registered, the same places offer it", async () => {
    const settings = service.dictationSettings();
    const { cloudKeyProvider } = await import("../client/choices.ts");
    assert.deepEqual(cloudKeyProvider(settings), { id: "fake", label: "Invented Cloud", languages: ["auto", "en", "he", "he+en"] });
    const settingsTool = dictationTools(service).find((candidate) => candidate.name === "dictation_settings") as unknown as { description: string; input: { shape: object } };
    assert.match(settingsTool.description, /cloud engine/i);
    assert.ok("cloudKeyFile" in settingsTool.input.shape);
  });
});

describe("Soniox in the service", () => {
  test("Soniox is always registered and staged; the stand-in only with PASEO_DICTATION_FAKE_CLOUD", async () => {
    const { cloudProviders } = await import("../server/cloud-providers.ts");
    assert.deepEqual(cloudProviders({}).map((provider) => [provider.id, provider.staged ?? false]), [["soniox", true]]);
    assert.deepEqual(cloudProviders({ PASEO_DICTATION_FAKE_CLOUD: "1" }).map((provider) => provider.id), ["soniox", "fake"]);
  });

  test("staged, stage 1: no key, nothing cloud shows to a person; the tool still takes a key file (agent parity)", async () => {
    await service.stop();
    cloud = Object.assign(fakeCloud(), { staged: true });
    service = make();
    await service.start();
    assert.equal("cloud" in service.dictationSettings(), false);
    assert.equal("cloud" in (await service.status()), false);
    const { cloudKeyProvider } = await import("../client/choices.ts");
    assert.equal(cloudKeyProvider(service.dictationSettings()), null, "no key row in Settings");
    const keyFile = join(home, "invented.key");
    await writeFile(keyFile, `${KEY}\n`, { mode: 0o600 });
    const result = await tool("dictation_settings").execute({ cloudProvider: "fake", cloudKeyFile: keyFile });
    assert.ok(!JSON.stringify(result).includes(KEY));
    assert.equal(service.dictationSettings().cloud!.hasKey, true);
  });

  test("staged, stage 2: with a key it runs only when picked (never by default); stage 3: one setting makes it the default", async () => {
    await service.stop();
    cloud = Object.assign(fakeCloud(), { staged: true });
    service = make();
    await service.start();
    await service.setCloudKey("fake", KEY, "settings");
    let n = 0;
    const go = async () => {
      const rec = await service.core.start({ id: `staged-${++n}` });
      await service.core.addChunk(rec.id, 0, new Uint8Array(3200).fill(1));
      await service.core.finish(rec.id, 1);
      await until(() => service.core.get(rec.id)!.state === "done", "done");
      return service.core.get(rec.id)!.text;
    };
    // Stage 2: saved, not the default. Settings shows it (to pick); status says local, so Auto never routes for it.
    let settings = service.dictationSettings();
    assert.deepEqual([settings.cloud!.engine, settings.cloud!.isDefault, settings.cloud!.active], [null, false, false]);
    assert.equal((await service.status()).cloud, null);
    assert.equal(await go(), "local1");
    assert.equal(cloud.opened.length, 0);
    settings = await service.setDictationSettings({ engine: "cloud" });
    assert.equal(settings.cloud!.active, true);
    assert.equal((await service.status()).cloud, "Invented Cloud");
    assert.equal(await go(), "kettle", "picked: the cloud engine");
    await service.setDictationSettings({ engine: null });
    assert.equal(await go(), "local1", "the pick undone: local again");
    // Stage 3: the numbers are OK'd; one stored setting makes it the default, live (no restart).
    settings = await service.setDictationSettings({ cloudDefault: true });
    assert.deepEqual([settings.cloud!.engine, settings.cloud!.isDefault, settings.cloud!.active], [null, true, true]);
    assert.equal(await go(), "kettle");
    await service.setDictationSettings({ engine: "local" });
    assert.equal(await go(), "local1", "a person can still pick the local model");
    // Auto (model "auto" or null) hands both picks back: the default runs again.
    assert.equal((await service.setDictationSettings({ model: "auto" })).cloud!.engine, null);
    assert.equal(await go(), "kettle");
    // The tool sets both (agent parity).
    const result = await tool("dictation_settings").execute({ engine: "cloud", cloudDefault: false });
    assert.match(result.text, /Cloud engine: Invented Cloud .*picked/);
  });

  test("a provider that isn't staged (the stand-in) is the default once its key is saved, as in #35", async () => {
    await service.setCloudKey("fake", KEY, "settings");
    const settings = service.dictationSettings();
    assert.deepEqual([settings.cloud!.isDefault, settings.cloud!.active], [true, true]);
  });

  test("saving a key checks it first: a refused key isn't saved, and neither answer repeats the key", async () => {
    cloud.checkResult = { ok: false, refused: true, message: "Invented Cloud: the key isn't valid." };
    await assert.rejects(service.setCloudKey("fake", KEY, "settings"), (error: Error) => error.message === "Invented Cloud: the key isn't valid." && !error.message.includes(KEY));
    assert.equal(service.dictationSettings().cloud!.hasKey, false);
    cloud.checkResult = { ok: true, message: "Key works." };
    const saved = await service.setCloudKey("fake", KEY, "settings");
    assert.equal(saved.cloud!.hasKey, true);
    assert.deepEqual(saved.cloud!.check, { ok: true, message: "Key works." });
    // A check that couldn't reach the provider still saves (the key may be fine): it says so.
    cloud.checkResult = { ok: false, message: "Invented Cloud couldn't be reached." };
    const unreached = await service.setCloudKey("fake", `${KEY}-2`, "settings");
    assert.equal(unreached.cloud!.hasKey, true);
    assert.deepEqual(unreached.cloud!.check, { ok: false, message: "Invented Cloud couldn't be reached." });
    assert.ok(!JSON.stringify(unreached).includes(KEY));
  });

  test("context terms come only from the person's list in Settings; none set, none sent", async () => {
    await service.setCloudKey("fake", KEY, "settings");
    const go = async (id: string) => {
      const rec = await service.core.start({ id });
      await service.core.addChunk(rec.id, 0, new Uint8Array(3200).fill(1));
      await service.core.finish(rec.id, 1);
      await until(() => service.core.get(rec.id)!.state === "done", "done");
    };
    await go("terms-1");
    assert.equal(cloud.opened[0]!.terms, undefined);
    const settings = await service.setDictationSettings({ cloudTerms: ["Paseo", " Sherpa ", ""] });
    assert.deepEqual(settings.cloud!.terms, ["Paseo", "Sherpa"]);
    await go("terms-2");
    assert.deepEqual(cloud.opened[1]!.terms, ["Paseo", "Sherpa"]);
    const tooMany = service.setDictationSettings({ cloudTerms: Array.from({ length: 201 }, (_, index) => `term${index}`) });
    await assert.rejects(tooMany, /at most 200/);
  });

  test("a monthly spend cap, off by default: at the cap the local model transcribes and the bar says why", async () => {
    let spent = 4.99;
    service.monthSpend = async () => spent;
    await service.setCloudKey("fake", KEY, "settings");
    assert.equal(service.dictationSettings().cloud!.cap, null);
    const settings = await service.setDictationSettings({ cloudCapUsd: 5 });
    assert.deepEqual(settings.cloud!.cap, { usd: 5, spentUsd: 4.99 });
    const under = await service.core.start({ id: "cap-one" });
    assert.equal(service.core.get(under.id)!.via, "cloud");
    await service.core.cancel(under.id);
    spent = 5;
    await service.refreshSpend();
    const over = await service.core.start({ id: "cap-two" });
    assert.equal(service.core.get(over.id)!.via, undefined);
    assert.equal(service.core.get(over.id)!.note, "This month's Invented Cloud spend reached its $5.00 cap, so the local model is transcribing.");
    await service.core.addChunk(over.id, 0, new Uint8Array(3200).fill(2));
    await service.core.finish(over.id, 1);
    await until(() => service.core.get(over.id)!.state === "done", "done locally");
    assert.equal(service.core.get(over.id)!.text, "local2");
    await service.setDictationSettings({ cloudCapUsd: null });
    const off = await service.core.start({ id: "cap-three" });
    assert.equal(service.core.get(off.id)!.via, "cloud", "no cap: the cloud engine again");
    await assert.rejects(service.setDictationSettings({ cloudCapUsd: -1 }), /0 or more/);
  });

  test("dictation_settings sets the terms and the cap (agent parity) and describes them", async () => {
    await service.setCloudKey("fake", KEY, "settings");
    const result = await tool("dictation_settings").execute({ cloudTerms: ["Paseo"], cloudCapUsd: 10 }, { agent: { id: "agent-1" } });
    assert.match(result.text, /Cloud terms: Paseo/);
    assert.match(result.text, /Monthly cap: \$0\.00 of \$10\.00/);
  });
});
