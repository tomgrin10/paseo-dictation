// The host's line of stopped recordings, as one window sees it: what each box shows, and delivery through the claim.
// No React or DOM, so it's tested on its own (tests/line.test.ts).
import type { QueueItem } from "../shared/contracts.ts";
import type { SendResult } from "./session.ts";

export type Landed = "sent" | "inserted" | "attachments" | "send-failed";

/** A box in this window that can take text: a chat (with `send`) or a new agent's box (insert only). */
export interface Destination {
  target: string;
  send?: (text: string) => Promise<SendResult>;
  /** `id` is the recording, so a box can place one from an earlier page after its draft (`fromEarlierPage`). */
  insert: (text: string, id: string) => boolean;
}

export interface LineDeps {
  /** Per window, so two windows never both deliver. */
  owner: string;
  claim(input: { id: string; owner: string }): Promise<{ ok: boolean }>;
  inserted(input: { id: string }): Promise<unknown>;
  fallback(input: { id: string; reason: "attachments" | "send-failed" }): Promise<unknown>;
}

export interface LandedItem { item: QueueItem; kind: Landed; at: number }

export class Line {
  private items: QueueItem[] = [];
  private raw: QueueItem[] = [];
  private readonly inflight = new Set<string>();
  /** Delivered here just now: the bar shows them landing for a beat. Newest last. */
  landed: LandedItem[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly deps: LineDeps;
  constructor(deps: LineDeps) { this.deps = deps; }

  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private changed() { for (const listener of this.listeners) listener(); }

  /** Every row in the line, for any box. */
  allItems(): QueueItem[] { return this.items; }

  /** What one box shows: its own recordings, oldest first. */
  itemsFor(target: string): QueueItem[] {
    return this.items.filter((item) => item.target === target).sort((a, b) => a.position - b.position);
  }

  /** A new list from the host; delivers what's ready for the boxes this window has. */
  update(items: QueueItem[], here: readonly Destination[]): void {
    this.raw = items;
    this.items = items.filter((item) => !this.landed.some((done) => done.item.id === item.id));
    this.changed();
    for (const item of this.items) {
      if (item.state !== "ready" || !item.deliverable || this.inflight.has(item.id)) continue;
      const box = here.find((destination) => destination.target === item.target);
      if (box) void this.deliver(item, box);
    }
  }

  /** A box just appeared in this window: deliver what was already waiting for it. */
  recheck(here: readonly Destination[]): void {
    this.update(this.raw, here);
  }

  forget(id: string): void {
    this.landed = this.landed.filter((done) => done.item.id !== id);
    this.changed();
  }

  private async deliver(item: QueueItem, box: Destination): Promise<void> {
    this.inflight.add(item.id);
    try {
      const claim = await this.deps.claim({ id: item.id, owner: this.deps.owner });
      if (!claim.ok) return;
      const text = item.text.trim();
      let kind: Landed = "inserted";
      if (text) {
        if (item.intent === "send" && box.send) {
          let result: SendResult | null = null;
          try { result = await box.send(text); } catch { result = null; }
          if (result?.sent) kind = "sent";
          else {
            kind = result ? "attachments" : "send-failed";
            await this.deps.fallback({ id: item.id, reason: kind }).catch(() => undefined);
          }
        }
        // Never lost: a box that can't take it leaves it in the line (and in Settings) for another try.
        if (kind !== "sent" && !box.insert(text, item.id)) return;
      }
      await this.deps.inserted({ id: item.id }).catch(() => undefined);
      this.items = this.items.filter((other) => other.id !== item.id);
      this.landed = [...this.landed, { item, kind, at: Date.now() }];
      this.changed();
    } catch {
      // The claim failed (host away): the next list tries again.
    } finally {
      this.inflight.delete(item.id);
    }
  }
}
