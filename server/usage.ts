// What the cloud engine costs over time (AGENTS.md "Cloud usage"): one line per closed stream in
// <PASEO_HOME>/dictation/usage.jsonl, and the sums the plugin page and dictation_usage show. Numbers and ids only:
// never text, audio or a key.
import { appendFile, chmod, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { UsageLine } from "./dictation-core/cloud.ts";

export type { UsageLine };

/** The rate a cost is worked out with: the provider's published price, or the one set in Settings. */
export interface UsageRate {
  usdPerHour: number;
  source: "published" | "user";
}

export type UsagePeriod = "day" | "week" | "month";
export const PERIODS: UsagePeriod[] = ["day", "week", "month"];
/** How many of each period the chart shows, the current one last. */
export const BUCKETS: Record<UsagePeriod, number> = { day: 14, week: 8, month: 6 };

const KINDS = new Set(["dictation", "retry", "key-check"]);
const OUTCOMES = new Set(["ok", "fallback", "error"]);
const SOURCES = new Set(["provider", "metered"]);

/** The line as stored: known fields only, so nothing else ever reaches the file. */
function clean(value: unknown): UsageLine | null {
  const item = value as Partial<UsageLine> | null;
  if (!item || item.v !== 1 || typeof item.provider !== "string" || typeof item.model !== "string" || typeof item.at !== "string") return null;
  if (!KINDS.has(item.kind as string) || !OUTCOMES.has(item.outcome as string) || !SOURCES.has(item.source as string)) return null;
  if (typeof item.seconds !== "number" || !Number.isFinite(item.seconds) || item.seconds < 0 || Number.isNaN(Date.parse(item.at))) return null;
  const number = (input: unknown) => (typeof input === "number" && Number.isFinite(input) && input >= 0 ? input : undefined);
  const tokens = item.tokens && typeof item.tokens === "object" ? { ...(number(item.tokens.audio) !== undefined ? { audio: number(item.tokens.audio) } : {}), ...(number(item.tokens.text) !== undefined ? { text: number(item.tokens.text) } : {}) } : undefined;
  const cost = number(item.costUsd);
  return {
    v: 1, id: typeof item.id === "string" ? item.id : null, provider: item.provider, model: item.model,
    kind: item.kind!, outcome: item.outcome!, at: item.at, seconds: item.seconds, source: item.source!,
    ...(tokens && Object.keys(tokens).length ? { tokens } : {}), ...(cost !== undefined ? { costUsd: cost } : {}),
  };
}

export class UsageStore {
  private writes: Promise<void> = Promise.resolve();
  readonly path: string;
  constructor(path: string) { this.path = path; }

  /** Appends one line (the file and its folder are private: 0600 / 0700). */
  append(line: UsageLine): Promise<void> {
    const item = clean(line);
    if (!item) return Promise.resolve();
    this.writes = this.writes.catch(() => undefined).then(async () => {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      await appendFile(this.path, `${JSON.stringify(item)}\n`, { mode: 0o600 });
      await chmod(this.path, 0o600);
    });
    return this.writes;
  }

  /** Lines whose `at` is in [since, until); a line it can't read is skipped. */
  async read(range: { since?: number; until?: number } = {}): Promise<UsageLine[]> {
    await this.writes.catch(() => undefined);
    let raw = "";
    try { raw = await readFile(this.path, "utf8"); } catch { return []; }
    const lines: UsageLine[] = [];
    for (const text of raw.split("\n")) {
      if (!text.trim()) continue;
      let item: UsageLine | null = null;
      try { item = clean(JSON.parse(text)); } catch { item = null; }
      if (!item) continue;
      const at = Date.parse(item.at);
      if (range.since !== undefined && at < range.since) continue;
      if (range.until !== undefined && at >= range.until) continue;
      lines.push(item);
    }
    return lines;
  }

  /** Spent since a time, in dollars (the monthly cap reads this). */
  async spentUsd(since: number, usdPerHour: number): Promise<number> {
    return sumUsd(await this.read({ since }), usdPerHour);
  }
}

/** Dollars kept in whole hundredths of a cent, so sums don't drift. */
const round = (usd: number) => Math.round(usd * 10_000) / 10_000;
const costOf = (line: UsageLine, usdPerHour: number) => line.costUsd ?? (line.seconds / 3600) * usdPerHour;
const sumUsd = (lines: UsageLine[], usdPerHour: number) => round(lines.reduce((sum, line) => sum + costOf(line, usdPerHour), 0));

/** The start of the period holding `at`, in UTC: midnight, Monday, the 1st. */
export function startOf(period: UsagePeriod, at: number): number {
  const date = new Date(at);
  const day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  if (period === "day") return day;
  if (period === "week") return day - ((date.getUTCDay() + 6) % 7) * 86_400_000;
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

/** The period before the one starting at `start`. */
function previous(period: UsagePeriod, start: number): number {
  if (period === "day") return start - 86_400_000;
  if (period === "week") return start - 7 * 86_400_000;
  const date = new Date(start);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1);
}

export interface UsageSummary {
  period: UsagePeriod;
  /** Oldest first; the last one is the current period. */
  buckets: Array<{ start: string; seconds: number; usd: number }>;
  total: { seconds: number; usd: number };
  monthUsd: number;
  rate: UsageRate;
  /** Worked out from seconds x rate (true), or every line's cost came from the provider (false). */
  estimate: boolean;
  /** Only when the monthly cap is on. */
  cap?: { usd: number; spentUsd: number };
}

export function usageSummary(lines: UsageLine[], options: { period: UsagePeriod; now: number; rate: UsageRate; capUsd?: number | null }): UsageSummary {
  const { period, now, rate } = options;
  const starts = [startOf(period, now)];
  while (starts.length < BUCKETS[period]) starts.unshift(previous(period, starts[0]!));
  const buckets = starts.map((start, index) => {
    const end = index + 1 < starts.length ? starts[index + 1]! : Number.POSITIVE_INFINITY;
    const inside = lines.filter((line) => { const at = Date.parse(line.at); return at >= start && at < end; });
    return { start: new Date(start).toISOString(), seconds: inside.reduce((sum, line) => sum + line.seconds, 0), usd: sumUsd(inside, rate.usdPerHour) };
  });
  const month = startOf("month", now);
  const monthUsd = sumUsd(lines.filter((line) => Date.parse(line.at) >= month), rate.usdPerHour);
  return {
    period,
    buckets,
    total: { seconds: lines.reduce((sum, line) => sum + line.seconds, 0), usd: sumUsd(lines, rate.usdPerHour) },
    monthUsd,
    rate,
    estimate: lines.length === 0 || lines.some((line) => line.costUsd === undefined),
    ...(typeof options.capUsd === "number" && options.capUsd > 0 ? { cap: { usd: options.capUsd, spentUsd: monthUsd } } : {}),
  };
}
