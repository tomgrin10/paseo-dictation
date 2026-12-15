// The bar's one line: the message box's host and this computer's own copy, merged (client/across.ts) and delivered
// (client/line.ts). The bar sets each copy's latest line here and reads rows per box; every action on a row goes to
// the copy that holds it. No React or DOM; tests/merged.test.ts.
import type { QueueItem } from "../shared/contracts.ts";
import { Across, type LineItem, type PendingStamp, type QueueApi } from "./across.ts";
import { Line, type Destination } from "./line.ts";

export interface MergedDeps {
  /** Per window, so two windows never both deliver. */
  owner: string;
  /** The message box's host; null until it's connected. */
  host(): QueueApi | null;
  /** This computer's copy; null when there's none (no desktop app, an older copy, or it's the host itself). */
  device(): QueueApi | null;
  /** This window's started recordings (Router.pending()). */
  pending(): readonly PendingStamp[];
  /** The boxes here that can take text. */
  destinations(): readonly Destination[];
}

const notYet = (): never => { throw new Error("Dictation isn't connected yet."); };
const offline: QueueApi = { claim: async () => ({ ok: false }), inserted: notYet, fallback: notYet, park: notYet, cancel: notYet, retry: notYet };

export class MergedLine {
  readonly line: Line;
  private readonly across: Across;
  private host: readonly QueueItem[] = [];
  private device: readonly QueueItem[] | null = null;
  private readonly deps: MergedDeps;

  constructor(deps: MergedDeps) {
    this.deps = deps;
    this.across = new Across({ engines: () => ({ host: deps.host() ?? offline, device: deps.device() }), pending: deps.pending });
    this.line = new Line({ owner: deps.owner, claim: this.across.claim, inserted: this.across.inserted, fallback: this.across.fallback });
  }

  /** The host's latest line. */
  setHost(items: readonly QueueItem[]): void { this.host = items; this.refresh(); }
  /** This computer's latest line; null the moment its copy goes away (its rows drop at once). */
  setDevice(items: readonly QueueItem[] | null): void { this.device = items; this.refresh(); }

  /** Merges, then delivers what's ready to the boxes here. Also call when a box appears. */
  refresh(): void { this.line.update(this.across.update(this.host, this.device), this.deps.destinations()); }

  /** One box's rows, oldest first, each knowing which copy holds it. */
  itemsFor(target: string): LineItem[] { return this.line.itemsFor(target) as LineItem[]; }
  /** True when a box's rows run on both copies: only then does a row say where it runs. */
  mixed(target: string): boolean { return new Set(this.itemsFor(target).map((item) => item.where)).size > 1; }

  /** Which copy holds a recording; null when it isn't in the line. */
  where(id: string): LineItem["where"] | null { return (this.line.allItems() as LineItem[]).find((item) => item.id === id)?.where ?? null; }

  cancel(id: string): Promise<unknown> { return this.across.cancel({ id }); }
  retry(id: string): Promise<unknown> { return this.across.retry({ id }); }
  park(id: string): Promise<unknown> { return this.across.park({ id }); }
}
