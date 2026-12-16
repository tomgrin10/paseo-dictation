/**
 * One watch per recording in each app window: several views want a recording's events (the mic button keeps text arriving
 * when no bar is on screen; the bar shows it). Each claims a lease; only the holder (the oldest live claim)
 * subscribes, so every event arrives once. When the holder goes, the next claim takes over and resubscribes; the
 * server sends the current state on subscribe, so nothing is lost in between. `DictationSession.apply` stays safe to
 * repeat anyway (AGENTS.md).
 */
export interface Lease {
  readonly id: string;
  release(): void;
}

export class WatchLeases {
  private claims = new Map<string, Lease[]>();
  private listeners = new Set<() => void>();
  /** Bumps on every change of holder, for useSyncExternalStore. */
  revision = 0;

  claim(id: string): Lease {
    const leases = this;
    const lease: Lease = { id, release() { leases.drop(lease); } };
    const list = this.claims.get(id) ?? [];
    list.push(lease);
    this.claims.set(id, list);
    if (list.length === 1) this.changed();
    return lease;
  }

  holds(lease: Lease): boolean {
    return this.claims.get(lease.id)?.[0] === lease;
  }

  /** Recordings with at least one claim. */
  get size(): number {
    return this.claims.size;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private drop(lease: Lease) {
    const list = this.claims.get(lease.id);
    const at = list?.indexOf(lease) ?? -1;
    if (!list || at < 0) return;
    list.splice(at, 1);
    if (list.length === 0) this.claims.delete(lease.id);
    if (at === 0) this.changed();
  }

  private changed() {
    this.revision++;
    for (const listener of this.listeners) listener();
  }
}
