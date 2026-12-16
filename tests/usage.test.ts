// Cost over time for the cloud engine (AGENTS.md "Cloud usage"). Every number here is invented.
import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { BUCKETS, UsageStore, startOf, usageSummary, type UsageLine } from "../server/usage.ts";

const NOW = Date.parse("2026-12-16T15:00:00Z"); // a Wednesday
const line = (at: string, seconds: number, extra: Partial<UsageLine> = {}): UsageLine => ({ v: 1, id: "rec-1", provider: "example", model: "example-rt", kind: "dictation", outcome: "ok", at, seconds, source: "metered", ...extra });

describe("usage store", () => {
  let dir: string;
  before(async () => { dir = await mkdtemp(join(tmpdir(), "dictation-usage-")); });
  after(async () => { await rm(dir, { recursive: true, force: true }); });

  test("appends one line per stream (0600), reads by range, skips lines it can't read", async () => {
    const store = new UsageStore(join(dir, "usage.jsonl"));
    await store.append(line("2026-12-14T10:00:00Z", 60));
    await store.append(line("2026-12-16T10:00:00Z", 120, { id: null, kind: "key-check", outcome: "error" }));
    assert.equal((await stat(join(dir, "usage.jsonl"))).mode & 0o777, 0o600);
    assert.equal((await store.read()).length, 2);
    assert.deepEqual((await store.read({ since: Date.parse("2026-12-15T00:00:00Z") })).map((item) => item.seconds), [120]);
    assert.deepEqual((await store.read({ until: Date.parse("2026-12-15T00:00:00Z") })).map((item) => item.seconds), [60]);
    const { appendFile } = await import("node:fs/promises");
    await appendFile(join(dir, "usage.jsonl"), "not json\n{\"v\":1}\n");
    assert.equal((await store.read()).length, 2, "a torn or foreign line is skipped, never a crash");
  });

  test("a line carries numbers and ids only: never text, audio or a key", async () => {
    const store = new UsageStore(join(dir, "only.jsonl"));
    await store.append({ ...line("2026-12-16T10:00:00Z", 5), text: "invented words", key: "sk-made-up", pcm: [1, 2] } as UsageLine);
    const raw = await readFile(join(dir, "only.jsonl"), "utf8");
    assert.doesNotMatch(raw, /invented words|sk-made-up|pcm/);
    assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ["at", "id", "kind", "model", "outcome", "provider", "seconds", "source", "v"]);
  });

  test("spentUsd: the provider's cost where it gave one, else seconds x the rate", async () => {
    const store = new UsageStore(join(dir, "spent.jsonl"));
    await store.append(line("2026-11-30T10:00:00Z", 3600));
    await store.append(line("2026-12-02T10:00:00Z", 1800));
    await store.append(line("2026-12-03T10:00:00Z", 3600, { source: "provider", costUsd: 0.5 }));
    assert.equal(await store.spentUsd(startOf("month", NOW), 0.12), 0.06 + 0.5);
  });
});

describe("cost over time", () => {
  const lines = [
    line("2026-12-16T09:00:00Z", 1800),
    line("2026-12-16T11:00:00Z", 900, { source: "provider" }),
    line("2026-12-15T09:00:00Z", 3600),
    line("2026-12-08T09:00:00Z", 7200),
    line("2026-11-20T09:00:00Z", 36000),
  ];

  test("periods start in UTC: days at midnight, weeks on Monday, months on the 1st", () => {
    assert.equal(new Date(startOf("day", NOW)).toISOString(), "2026-12-16T00:00:00.000Z");
    assert.equal(new Date(startOf("week", NOW)).toISOString(), "2026-12-14T00:00:00.000Z");
    assert.equal(new Date(startOf("month", NOW)).toISOString(), "2026-12-01T00:00:00.000Z");
  });

  test("buckets per period, oldest first, the current one last; empty ones are zero", () => {
    const days = usageSummary(lines, { period: "day", now: NOW, rate: { usdPerHour: 0.12, source: "published" } });
    assert.equal(days.buckets.length, BUCKETS.day);
    assert.equal(days.buckets.at(-1)!.start, "2026-12-16T00:00:00.000Z");
    assert.equal(days.buckets.at(-1)!.seconds, 2700);
    assert.equal(days.buckets.at(-1)!.usd, 0.09);
    assert.equal(days.buckets.at(-2)!.usd, 0.12);
    assert.equal(days.buckets.at(-3)!.usd, 0);
    const weeks = usageSummary(lines, { period: "week", now: NOW, rate: { usdPerHour: 0.12, source: "published" } });
    assert.equal(weeks.buckets.length, BUCKETS.week);
    assert.equal(weeks.buckets.at(-1)!.usd, 0.21);
    assert.equal(weeks.buckets.at(-2)!.usd, 0.24);
    const months = usageSummary(lines, { period: "month", now: NOW, rate: { usdPerHour: 0.12, source: "published" } });
    assert.equal(months.buckets.length, BUCKETS.month);
    assert.deepEqual(months.buckets.slice(-2).map((bucket) => bucket.usd), [1.2, 0.45]);
  });

  test("the total covers every line; this month's spend is separate; cents are kept, not floats", () => {
    const summary = usageSummary(lines, { period: "day", now: NOW, rate: { usdPerHour: 0.12, source: "published" } });
    assert.equal(summary.total.usd, 1.65);
    assert.equal(summary.total.seconds, 49500);
    assert.equal(summary.monthUsd, 0.45);
  });

  test("an estimate unless the provider gave the cost of every line; the rate it used comes with it", () => {
    const rate = { usdPerHour: 0.2, source: "user" as const };
    const estimated = usageSummary(lines, { period: "day", now: NOW, rate });
    assert.equal(estimated.estimate, true);
    assert.deepEqual(estimated.rate, rate);
    const billed = usageSummary([line("2026-12-16T09:00:00Z", 60, { source: "provider", costUsd: 0.01 })], { period: "day", now: NOW, rate });
    assert.equal(billed.estimate, false);
    assert.equal(billed.total.usd, 0.01);
  });

  test("the monthly cap: off is absent; on shows what's spent of it", () => {
    const off = usageSummary(lines, { period: "month", now: NOW, rate: { usdPerHour: 0.12, source: "published" } });
    assert.equal(off.cap, undefined);
    const on = usageSummary(lines, { period: "month", now: NOW, rate: { usdPerHour: 0.12, source: "published" }, capUsd: 5 });
    assert.deepEqual(on.cap, { usd: 5, spentUsd: 0.45 });
  });
});

describe("the page's words", async () => {
  const { usageWords, dollarWords } = await import("../client/choices.ts");
  const usage = (period: "day" | "week" | "month", estimate = true) => ({
    provider: "Invented Cloud", period, estimate, monthUsd: 0.45, rate: { usdPerHour: 0.12, source: "published" as const },
    total: { seconds: 49500, usd: 1.65 },
    buckets: [{ start: "2026-12-01T00:00:00.000Z", seconds: 0, usd: 0 }, { start: period === "month" ? "2026-11-01T00:00:00.000Z" : "2026-12-14T00:00:00.000Z", seconds: 3600, usd: 0.12 }, { start: "2026-12-16T00:00:00.000Z", seconds: 2700, usd: 0.09 }],
  });

  test("the total, its hours, and whether it's an estimate", () => {
    assert.equal(usageWords(usage("day")).total, "$1.65");
    assert.equal(usageWords(usage("day")).totalDetail, "13.8 h of audio · estimate");
    assert.equal(usageWords(usage("day", false)).totalDetail, "13.8 h of audio");
    assert.equal(dollarWords(0.001), "under $0.01");
    assert.equal(dollarWords(0), "$0.00");
  });

  test("each bar says its period, its cost and its time; the current one by name", () => {
    assert.equal(usageWords(usage("day")).bucket(2), "Today: $0.09 · 45 min");
    assert.equal(usageWords(usage("day")).bucket(1), "Dec 14: $0.12 · 1.0 h");
    assert.equal(usageWords(usage("week")).bucket(1), "Week of Dec 14: $0.12 · 1.0 h");
    assert.equal(usageWords(usage("month")).bucket(1), "November 2026: $0.12 · 1.0 h");
    assert.equal(usageWords(usage("week")).last, "This week");
    assert.equal(usageWords(usage("day")).first, "Dec 1");
  });
});

describe("the section follows the key", () => {
  test("saving or removing the key, or setting the cap, reloads the cost at once (not on the next minute's poll)", async () => {
    const source = await readFile(new URL("../client/usage.tsx", import.meta.url), "utf8");
    assert.match(source, /const cloud = useDictationSettings\(\)\.data\?\.cloud/);
    assert.match(source, /const keyed = `\$\{cloud\?\.hasKey \?\? false\}:\$\{cloud\?\.cap\?\.usd \?\? ""\}`/);
    assert.match(source, /\}, \[keyed\]\);/);
  });
});

describe("spend vs cap shows once", () => {
  test("the cap row is only the control; this month's spend is the Cloud cost meter's", async () => {
    const capRow = await readFile(new URL("../client/cloud-key.tsx", import.meta.url), "utf8");
    assert.doesNotMatch(capRow, /spentUsd/);
    const page = await readFile(new URL("../client/usage.tsx", import.meta.url), "utf8");
    assert.match(page, /cap\.spentUsd/);
  });
});

describe("the Cloud cost block lines up with the settings rows", () => {
  // Paseo's SettingsSection gives its content no inset; SettingsRow pads its own text (16 px each side). Anything
  // else placed straight in a section sits 16 px left of the rows, and the chart's last axis label reached the edge.
  // The render check (`CHECK_INSET=1` in the usage renders) measures it in the page; this holds the code side.
  test("every free-standing piece of the section goes through RowInset", async () => {
    const kit = await readFile(new URL("../client/kit.tsx", import.meta.url), "utf8");
    assert.match(kit, /export const ROW_INSET = 16;/);
    assert.match(kit, /export function RowInset\(/);
    const page = await readFile(new URL("../client/usage.tsx", import.meta.url), "utf8");
    const section = page.slice(page.indexOf('<SettingsSection title="Cloud cost">'), page.indexOf("</SettingsSection>"));
    for (const piece of ["<UsageCard", "<CapMeter", "{problem ?"]) {
      const line = section.split("\n").find((each) => each.includes(piece));
      assert.ok(line, piece);
      assert.match(line, /<RowInset>/, `${piece} sits inside RowInset`);
    }
    const rate = page.slice(page.indexOf("function RateRow"));
    assert.match(rate, /<RowInset>\s*<View style=\{\{ flexDirection: "row"/, "the price field lines up with the row above it");
  });
});
