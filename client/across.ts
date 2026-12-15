// One line across two copies: the message box's host and this computer's own copy (client/devices.ts). Each host
// keeps its own line and its own claim gate (server/dictation-core/queue.ts); this file merges the two lines into the
// one the bar shows, and holds a later item back while an earlier one for the same chat or box sits in the other line.
// No React or DOM; tests/across.test.ts.
//
// Order: `stampedAt` (the renderer's clock at start, the same for both copies), because each host's `createdAt` is
// its own clock and two machines' clocks disagree. Within one copy the host's own order stands (`position`).
import type { QueueFallback, QueueItem } from "../shared/contracts.ts";
import { findThisDevice, onCopiesChange, type DesktopHost, type DeviceEngine, type RegisteredCopy } from "./devices.ts";

export type Where = "host" | "device";
/** A row of the merged line: the host's item, plus which copy holds it. */
export type LineItem = QueueItem & { where: Where };

/** A recording this window started that may not be listed in its copy's line yet (Router.pending()). */
export interface PendingStamp {
  id: string;
  stampedAt: number;
  /** Known from stop (finish); a recording still going has none yet and holds nothing back. */
  target: string | null;
  where: Where;
}

export type QueueApi = Pick<DeviceEngine, "claim" | "inserted" | "fallback" | "park" | "cancel" | "retry">;
/** `device` is null when this computer has no v2 copy, or it went away. */
export interface Engines { host: QueueApi; device: QueueApi | null }

/** Earlier first: by stamp; an item made before stamps existed counts as older than any stamped one. */
function earlier(a: QueueItem, b: QueueItem): boolean {
  if (a.stampedAt !== undefined && b.stampedAt !== undefined) return a.stampedAt < b.stampedAt;
  if (a.stampedAt === undefined && b.stampedAt === undefined) return a.createdAt < b.createdAt;
  return a.stampedAt === undefined;
}

/**
 * The bar's line: both lines, each in its host's order, interleaved by stamp. An id in both lines moved to the host
 * mid-way (client/route.ts): the host's row stands. `device` is null when there's no copy on this computer or it went
 * away; its line then drops out at once, never a stale snapshot.
 */
export function mergeLines(host: readonly QueueItem[], device: readonly QueueItem[] | null): LineItem[] {
  const hostIds = new Set(host.map((item) => item.id));
  const a = [...host].sort((x, y) => x.position - y.position);
  const b = (device ?? []).filter((item) => !hostIds.has(item.id)).sort((x, y) => x.position - y.position);
  const out: LineItem[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    // Ties go to the host.
    if (j >= b.length || (i < a.length && !earlier(b[j]!, a[i]!))) out.push({ ...a[i++]!, where: "host" });
    else out.push({ ...b[j++]!, where: "device" });
  }
  return out;
}

export type GateReason = "not-ready" | "earlier-first" | "claimed" | "gone";

/**
 * The cross-copy half of the delivery gate: `id` may be claimed on its own copy only when nothing earlier for the
 * same target sits in the other copy's line, or was started here and isn't listed yet (`pending`). The copy's own
 * claim does the rest (ready, its own earlier items, other windows).
 */
export function crossGate(id: string, line: readonly LineItem[], pending: readonly PendingStamp[] = []): { ok: boolean; reason?: GateReason } {
  const index = line.findIndex((item) => item.id === id);
  if (index < 0) return { ok: false, reason: "gone" };
  const item = line[index]!;
  if (item.target === null) return { ok: true };
  for (const other of line.slice(0, index)) {
    if (other.where !== item.where && other.target === item.target) return { ok: false, reason: "earlier-first" };
  }
  const listed = new Set(line.map((entry) => entry.id));
  for (const stamp of pending) {
    if (listed.has(stamp.id) || stamp.target !== item.target) continue;
    if (item.stampedAt === undefined || stamp.stampedAt < item.stampedAt) return { ok: false, reason: "earlier-first" };
  }
  return { ok: true };
}

/** The copy that holds an item, for every action on it (claim, inserted, fallback, park, cancel, retry). */
export function engineFor(item: Pick<LineItem, "where">, engines: Engines): QueueApi | null {
  return item.where === "host" ? engines.host : engines.device;
}

export interface AcrossDeps {
  engines(): Engines;
  /** This window's started recordings (Router.pending()). */
  pending(): readonly PendingStamp[];
}

/**
 * The merged line as one window holds it. `claim`, `inserted` and `fallback` have LineDeps' shapes (client/line.ts),
 * so `Line` delivers across both copies without knowing there are two.
 */
export class Across {
  private line: LineItem[] = [];
  /** Ids seen in a line: a pending stamp whose recording was listed and then left the line is finished. */
  private readonly seen = new Set<string>();
  /**
   * Delivered here, but the copy that held it didn't hear so (it went away). If the same id shows up on the host (the
   * recording moved), it's marked inserted there instead of being delivered again.
   */
  private readonly owed = new Set<string>();
  private readonly deps: AcrossDeps;
  constructor(deps: AcrossDeps) { this.deps = deps; }

  /** Merges the latest lines and returns the rows; call on every change of either line. */
  update(host: readonly QueueItem[], device: readonly QueueItem[] | null): LineItem[] {
    const merged = mergeLines(host, device);
    for (const item of merged) this.seen.add(item.id);
    for (const item of merged) {
      if (item.where === "host" && this.owed.has(item.id)) this.settle(item.id);
    }
    this.line = merged.filter((item) => !this.owed.has(item.id));
    return this.line;
  }

  get items(): readonly LineItem[] { return this.line; }

  private pending(): PendingStamp[] {
    return this.deps.pending().filter((stamp) => !this.owed.has(stamp.id) && !(this.seen.has(stamp.id) && !this.line.some((item) => item.id === stamp.id)));
  }

  private settle(id: string) {
    void this.deps.engines().host.inserted({ id }).then(() => { this.owed.delete(id); }, () => undefined);
  }

  private find(id: string): LineItem | undefined { return this.line.find((item) => item.id === id); }

  /** LineDeps.claim: the cross-copy gate, then the claim on the copy that holds the item. */
  readonly claim = async (input: { id: string; owner: string }): Promise<{ ok: boolean; reason?: GateReason }> => {
    const gate = crossGate(input.id, this.line, this.pending());
    if (!gate.ok) return gate;
    const engine = engineFor(this.find(input.id)!, this.deps.engines());
    if (!engine) return { ok: false, reason: "gone" };
    return engine.claim(input).catch(() => ({ ok: false, reason: "gone" as const }));
  };

  /** LineDeps.inserted: tells the copy that held it; if that copy is gone, the host hears it when the id moves there. */
  readonly inserted = async (input: { id: string }): Promise<unknown> => {
    const item = this.find(input.id);
    const where: Where = item?.where ?? "host";
    const engine = engineFor({ where }, this.deps.engines());
    try {
      if (!engine) throw new Error("gone");
      return await engine.inserted(input);
    } catch (error) {
      if (where === "host") throw error;
      this.owed.add(input.id);
      this.line = this.line.filter((entry) => entry.id !== input.id);
      return null;
    }
  };

  /** LineDeps.fallback, on the copy that holds the item. */
  readonly fallback = async (input: { id: string; reason: QueueFallback }): Promise<unknown> => this.on(input.id).fallback(input);
  readonly park = async (input: { id: string }): Promise<unknown> => this.on(input.id).park(input);
  readonly cancel = async (input: { id: string }): Promise<unknown> => this.on(input.id).cancel(input);
  readonly retry = async (input: { id: string }): Promise<unknown> => this.on(input.id).retry(input);

  private on(id: string): QueueApi {
    const engine = engineFor(this.find(id) ?? { where: "host" }, this.deps.engines());
    if (!engine) throw new Error("That recording was on this computer's Paseo, which went away; it moves over on its own.");
    return engine;
  }
}

type Scope = Record<symbol, unknown>;

/**
 * This computer's line, for as long as its copy is registered: `listener(items)` on every change, and `null` the
 * moment the copy unregisters or stops answering, so the merge drops it at once. Returns the unsubscribe.
 */
export function watchDeviceLine(desktop: DesktopHost | null, listener: (items: QueueItem[] | null) => void, scope?: Scope): () => void {
  let current: RegisteredCopy | null = null;
  let stop: (() => void) | null = null;
  let first = true;
  const follow = () => {
    const copy = findThisDevice(desktop, scope);
    if (copy === current && !first) return;
    first = false;
    stop?.();
    stop = null;
    current = copy;
    if (!copy) { listener(null); return; }
    stop = copy.engine.watchQueue((items) => { if (current === copy) listener(items); });
  };
  const unsubscribe = onCopiesChange(follow, scope);
  follow();
  return () => { unsubscribe(); stop?.(); stop = null; current = null; };
}
