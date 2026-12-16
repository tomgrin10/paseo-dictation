// Cloud usage through the service, the RPC's data and the dictation_usage tool. Invented keys, words and numbers.
import { strict as assert } from "node:assert";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fakeCloud, type FakeCloud } from "../server/dictation-core/fake-cloud.ts";
import { DictationService } from "../server/service.ts";
import { dictationTools } from "../server/tools.ts";

const KEY = "sk-invented-key-41c2";
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
async function until(check: () => boolean | Promise<boolean>, label: string) {
  for (let i = 0; i < 2000; i++) { if (await check()) return; await tick(); }
  throw new Error(`timed out waiting for ${label}`);
}

let home: string;
let cloud: FakeCloud;
let service: DictationService;
const make = (providers = [cloud]) => new DictationService({ home, serveSocket: false, providers, engine: { transcribe: async () => "local" } });
type Run = { execute(input: object, context?: object): Promise<{ text: string; structuredContent?: unknown; isError?: boolean }> };
const toolOf = (target: DictationService, name: string) => dictationTools(target).find((candidate) => candidate.name === name) as unknown as Run | undefined;
const usagePath = () => join(home, "dictation", "usage.jsonl");
const seed = (lines: object[]) => appendFile(usagePath(), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
const invented = (at: string, seconds: number) => ({ v: 1, id: "rec-x", provider: "fake", model: "invented-1", kind: "dictation", outcome: "ok", at, seconds, source: "metered" });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "dictation-usage-service-"));
  cloud = fakeCloud();
  cloud.rate = { usdPerHour: 0.12, source: "invented price page" };
  service = make();
  await service.start();
});
afterEach(async () => {
  await service.stop();
  await rm(home, { recursive: true, force: true });
});

describe("cloud usage is hidden until a cloud key is saved", () => {
  test("no provider: no usage, no tool", async () => {
    const dark = make([]);
    await dark.start();
    assert.equal(await dark.dictationUsage(), null);
    assert.equal(toolOf(dark, "dictation_usage"), undefined, "no cloud words for agents");
    await dark.stop();
  });

  test("a provider but no key: no usage on the page; the tool says why, with no numbers", async () => {
    await seed([invented("2026-12-16T10:00:00Z", 600)]);
    assert.equal(await service.dictationUsage(), null);
    const said = await toolOf(service, "dictation_usage")!.execute({});
    assert.match(said.text, /No cloud engine key is saved/);
    assert.doesNotMatch(said.text, /\$/);
  });

  test("with a key: the summary, the provider and the rate it used", async () => {
    await service.setCloudKey("fake", KEY, "settings");
    const usage = (await service.dictationUsage())!;
    assert.equal(usage.provider, "Invented Cloud");
    assert.equal(usage.period, "day", "days by default");
    assert.deepEqual(usage.rate, { usdPerHour: 0.12, source: "published", from: "invented price page" });
    assert.equal(usage.estimate, true);
    assert.equal(usage.buckets.length, 14);
  });
});

describe("what a stream used is kept", () => {
  test("each closed stream adds one line, from the core's onUsage", async () => {
    await service.setCloudKey("fake", KEY, "settings");
    const rec = await service.core.start({ id: "usage-rec-1" });
    await service.core.addChunk(rec.id, 0, new Uint8Array(3200).fill(1));
    await service.core.finish(rec.id, 1);
    await until(async () => (await readFile(usagePath(), "utf8").catch(() => "")).includes("usage-rec-1"), "the usage line");
    const lines = (await readFile(usagePath(), "utf8")).trim().split("\n").map((text) => JSON.parse(text));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].provider, "fake");
    assert.equal(lines[0].kind, "dictation");
    assert.doesNotMatch(await readFile(usagePath(), "utf8"), new RegExp(`${KEY}|kettle`), "no key, no words");
  });
});

describe("the period, the rate and the cap", () => {
  test("the period is remembered on the server, across a restart", async () => {
    await service.setCloudKey("fake", KEY, "settings");
    assert.equal((await service.setUsage({ period: "week" }, "settings"))!.period, "week");
    await service.stop();
    service = make();
    await service.start();
    assert.equal((await service.dictationUsage())!.period, "week");
    const file = JSON.parse(await readFile(join(home, "dictation", "settings.json"), "utf8"));
    assert.equal(file.usagePeriod, "week");
  });

  test("the rate is editable; clearing it goes back to the published one; a bad one is refused", async () => {
    await service.setCloudKey("fake", KEY, "settings");
    await seed([invented(new Date().toISOString(), 3600)]);
    const set = (await service.setUsage({ usdPerHour: 0.3 }, "settings"))!;
    assert.deepEqual(set.rate, { usdPerHour: 0.3, source: "user" });
    assert.equal(set.total.usd, 0.3);
    assert.equal(service.usageRate()!.usdPerHour, 0.3, "the spend cap reads the same rate");
    const back = (await service.setUsage({ usdPerHour: null }, "settings"))!;
    assert.equal(back.rate.source, "published");
    await assert.rejects(service.setUsage({ usdPerHour: -1 }, "settings"), /a price per hour of 0 or more/);
    const audit = (await readFile(join(home, "dictation", "audit.jsonl"), "utf8")).trim().split("\n").map((text) => JSON.parse(text));
    assert.ok(audit.some((entry) => entry.what === "usage" && entry.usdPerHour === 0.3));
  });

  test("a provider with no published rate: no dollars until one is set", async () => {
    delete cloud.rate;
    await service.setCloudKey("fake", KEY, "settings");
    const usage = (await service.dictationUsage())!;
    assert.equal(usage.rate, null);
    assert.equal(usage.total.usd, 0);
  });

  test("spend vs cap shows only while the monthly cap is on (off by default)", async () => {
    await service.setCloudKey("fake", KEY, "settings");
    await seed([invented(new Date().toISOString(), 3600)]);
    assert.equal((await service.dictationUsage())!.cap, undefined);
    await service.setDictationSettings({ cloudCapUsd: 5 });
    assert.deepEqual((await service.dictationUsage())!.cap, { usd: 5, spentUsd: 0.12 });
    assert.deepEqual(service.dictationSettings().cloud?.cap, { usd: 5, spentUsd: 0.12 }, "the spend cap counts from the same store, at the same rate");
  });
});

describe("agent parity: dictation_usage", () => {
  test("reads the summary in words, and sets the period and the rate like Settings", async () => {
    await service.setCloudKey("fake", KEY, "settings");
    await seed([invented(new Date().toISOString(), 1800)]);
    const tool = toolOf(service, "dictation_usage")!;
    const read = await tool.execute({});
    assert.match(read.text, /Invented Cloud/);
    assert.match(read.text, /\$0\.06/);
    assert.match(read.text, /estimate/i);
    assert.match(read.text, /\$0\.12 per hour/);
    await tool.execute({ period: "month", usdPerHour: 0.2 }, { agentId: "agent-1" });
    const usage = (await service.dictationUsage())!;
    assert.equal(usage.period, "month");
    assert.equal(usage.rate!.usdPerHour, 0.2);
  });
});
