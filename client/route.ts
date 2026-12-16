// Sends each recording to the copy that transcribes it: this computer's (client/devices.ts) or the message box's
// own host. A recording stays where it started. If this computer's copy goes away mid-recording (a reload, sleep,
// an uninstall), the recording moves to the host: every part is sent there again and it finishes there. Nothing is
// lost; the parts already on this computer also stay there, listed as interrupted and retryable.
import type { DictationEventInfo, RecordingSummary } from "../shared/contracts.ts";
import { deviceName, type Choice, type DeviceEngine, type RegisteredCopy } from "./devices.ts";
import type { PendingStamp } from "./across.ts";
import type { SessionApi } from "./session.ts";

export interface Where {
  /** Transcribed on this computer (its own copy), not the message box's host. */
  onDevice: boolean;
  /** "this Mac" or the host's label. */
  label: string;
  /** Plain words when it isn't where you asked, or moved; else null. */
  note: string | null;
}

export type HostApi = SessionApi & Pick<DeviceEngine, "wav"> & { status?(input: Record<string, never>): Promise<{ cloud?: string | null }> };

export interface RouterDeps {
  /** The message box's host (its own copy's RPCs). Null until the box has mounted. */
  host(): HostApi | null;
  /** The host's label, or "this Mac" when the message box's host is this computer. */
  hostLabel(): string;
  choose(): Promise<Choice>;
  isRegistered(copy: RegisteredCopy): boolean;
  /** Called when the registry changes; returns an unsubscribe. */
  onCopiesChange(listener: () => void): () => void;
  /** Events for this computer's recordings (the host's come through the watch subscription). */
  emit(event: DictationEventInfo): void;
  pollMs?: number;
  /** This renderer's clock (the one `stampedAt` is on). */
  now?: () => number;
  moveBackoffMs?: (attempt: number) => number;
}

interface Pinned {
  id: string;
  /** The renderer's clock at start; a move passes the same stamp, so the recording keeps its place in line. */
  stampedAt: number | undefined;
  /** Non-null while it's on this computer. */
  copy: RegisteredCopy | null;
  /** Mid-move to the host: every call waits for it. */
  moving: Promise<void> | null;
  /** Moved off this computer but the host hasn't taken it yet. */
  needsMove: boolean;
  note: string | null;
  /** Parts as sent (base64), kept while it's on this computer so the host can take over. */
  parts: Map<number, string>;
  total: number | null;
  /** finish's full input (Send or Edit, and where to), so a moved recording is finished the same way on the host. */
  finishInput: Parameters<SessionApi["finish"]>[0] | null;
  /** The host's answer to finish, when the move already finished it. */
  finished: RecordingSummary | null;
  poll: ReturnType<typeof setInterval> | null;
  closed: boolean;
}

const eventOf = (summary: RecordingSummary): DictationEventInfo => ({
  id: summary.id, state: summary.state, text: summary.text, pending: summary.pending, ...(summary.error ? { error: summary.error } : {}),
});

export class Router implements SessionApi {
  private readonly pinned = new Map<string, Pinned>();
  private choice: Promise<Choice> | null = null;
  private readonly unsubscribe: () => void;
  private readonly deps: RouterDeps;
  private readonly listeners = new Set<() => void>();
  private version = 0;

  constructor(deps: RouterDeps) {
    this.deps = deps;
    this.unsubscribe = deps.onCopiesChange(() => this.checkCopies());
  }

  /** For React: a number that changes whenever where() may have changed. */
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  get revision(): number { return this.version; }
  private changed() {
    this.version++;
    for (const listener of [...this.listeners]) listener();
  }

  dispose(): void {
    this.unsubscribe();
    for (const rec of this.pinned.values()) this.close(rec);
  }

  private host(): HostApi {
    const api = this.deps.host();
    if (!api) throw new Error(`Dictation isn't connected to ${this.deps.hostLabel()} yet.`);
    return api;
  }

  /** Where a recording is transcribed. */
  where(id: string | null): Where {
    const rec = id ? this.pinned.get(id) : undefined;
    const label = this.deps.hostLabel();
    if (!rec) return { onDevice: false, label, note: null };
    if (rec.copy) return { onDevice: true, label: deviceName(rec.copy.device.platform), note: null };
    return { onDevice: false, label, note: rec.note };
  }

  /**
   * Recordings this window started that may not be in their copy's line yet (still recording, parts uploading, or the
   * line not read since). The cross-copy gate (client/line.ts) holds later items for the same target behind them.
   */
  pending(): PendingStamp[] {
    const out: PendingStamp[] = [];
    for (const rec of this.pinned.values()) {
      if (rec.stampedAt === undefined) continue;
      out.push({ id: rec.id, stampedAt: rec.stampedAt, target: rec.finishInput?.target ?? null, where: rec.copy ? "device" : "host" });
    }
    return out;
  }

  /** Pressing the mic warms the engine that will take the recording; start() reuses the same choice. */
  async warm(): Promise<{ ok: boolean; problem: string | null }> {
    const choice = this.choice ??= this.deps.choose();
    const chosen = await choice;
    return chosen.copy ? chosen.copy.engine.warm({}) : this.host().warm({});
  }

  async start(input: { id: string; stampedAt?: number; ageMs?: number }): Promise<RecordingSummary> {
    const choice = this.choice ?? this.deps.choose();
    this.choice = null;
    const chosen = await choice.catch((): Choice => ({ where: "host", copy: null, note: null }));
    const rec: Pinned = { id: input.id, stampedAt: input.stampedAt, copy: chosen.copy, moving: null, needsMove: false, note: chosen.note, parts: new Map(), total: null, finishInput: null, finished: null, poll: null, closed: false };
    this.pinned.set(input.id, rec);
    this.changed();
    const summary = await this.call(rec, (api) => api.start(input));
    if (rec.copy) this.watch(rec);
    return summary;
  }

  async chunk(input: { id: string; seq: number; pcm: string }): Promise<{ seq: number }> {
    const rec = this.pinned.get(input.id);
    if (!rec) return this.host().chunk(input);
    if (rec.copy) rec.parts.set(input.seq, input.pcm);
    return this.call(rec, (api) => api.chunk(input));
  }

  /** Live audio for the cloud engine: only ever to the host (the one with the key); a recording on this Mac sends none. */
  async stream(input: { id: string; at: number; pcm: string }): Promise<{ ok: boolean }> {
    const rec = this.pinned.get(input.id);
    if (rec?.copy) return { ok: false };
    const host = this.host();
    return host.stream ? host.stream(input) : { ok: false };
  }

  async finish(input: Parameters<SessionApi["finish"]>[0]): Promise<RecordingSummary> {
    const rec = this.pinned.get(input.id);
    if (!rec) return this.host().finish(input);
    rec.total = input.total;
    rec.finishInput = input;
    const summary = await this.call(rec, (api) => api.finish(input));
    return rec.finished ?? summary;
  }

  async cancel(input: { id: string }): Promise<RecordingSummary> {
    const rec = this.pinned.get(input.id);
    if (!rec) return this.host().cancel(input);
    try { return await this.call(rec, (api) => api.cancel(input)); } finally { this.close(rec); }
  }

  async retry(input: { id: string }): Promise<RecordingSummary> {
    const rec = this.pinned.get(input.id);
    if (!rec) return this.host().retry(input);
    const summary = await this.call(rec, (api) => api.retry(input));
    if (rec.copy) this.watch(rec);
    return summary;
  }

  async inserted(input: { id: string }): Promise<RecordingSummary> {
    const rec = this.pinned.get(input.id);
    if (!rec) return this.host().inserted(input);
    try { return await this.call(rec, (api) => api.inserted(input)); } finally { this.close(rec); }
  }

  /** The recording's audio, from whichever copy holds it. */
  async wav(input: { id: string }): Promise<{ wav: string; name: string }> {
    const rec = this.pinned.get(input.id);
    const copy = rec?.copy;
    if (copy && this.deps.isRegistered(copy)) return copy.engine.wav(input);
    return this.host().wav(input);
  }

  /** Runs a call where the recording lives; if this computer's copy is gone or fails, moves it to the host first. */
  private async call<T>(rec: Pinned, run: (api: SessionApi) => Promise<T>): Promise<T> {
    const copy = rec.copy;
    if (copy) {
      if (this.deps.isRegistered(copy)) {
        try {
          return await run(copy.engine);
        } catch (error) {
          if (rec.copy !== copy) return this.call(rec, run);
          // A refusal from a working copy (bad input) isn't a reason to move: only a copy that stopped answering.
          if (this.deps.isRegistered(copy) && await answers(copy.engine)) throw error;
        }
      }
      this.leave(rec, "went away");
    }
    await this.move(rec);
    return run(this.host());
  }

  /** Marks the recording as moving to the host. */
  private leave(rec: Pinned, why: string) {
    if (!rec.copy) return;
    const name = deviceName(rec.copy.device.platform);
    rec.copy = null;
    rec.needsMove = true;
    rec.note = `${name === "this Mac" ? "Your Mac" : capital(name)} ${why}, so this finishes on ${this.deps.hostLabel()}.`;
    if (rec.poll) clearInterval(rec.poll);
    rec.poll = null;
    this.changed();
  }

  /** Sends every kept part to the host, and finish if it was already pressed. Retried until it works. */
  private move(rec: Pinned): Promise<void> {
    if (!rec.needsMove) return rec.moving ?? Promise.resolve();
    rec.moving ??= (async () => {
      try {
        const host = this.host();
        // The same stamp, and how long ago it started on this renderer's clock: it keeps its place in the host's line.
        const stamp = rec.stampedAt !== undefined ? { stampedAt: rec.stampedAt, ageMs: Math.max(0, (this.deps.now ?? Date.now)() - rec.stampedAt) } : {};
        await host.start({ id: rec.id, ...stamp });
        for (const seq of [...rec.parts.keys()].sort((a, b) => a - b)) await host.chunk({ id: rec.id, seq, pcm: rec.parts.get(seq)! });
        if (rec.total !== null) {
          rec.finished = await host.finish(rec.finishInput ?? { id: rec.id, total: rec.total });
          this.deps.emit(eventOf(rec.finished));
        }
        rec.needsMove = false;
        rec.parts.clear();
      } finally {
        rec.moving = null;
      }
    })();
    return rec.moving;
  }

  /** The other copy can't push events through Paseo's subscription to this box, so its state is read on a timer. */
  private watch(rec: Pinned) {
    if (rec.poll || !rec.copy) return;
    const copy = rec.copy;
    rec.poll = setInterval(() => {
      if (rec.copy !== copy) return;
      if (!this.deps.isRegistered(copy)) { void this.moveInBackground(rec); return; }
      void copy.engine.get({ id: rec.id }).then(({ recording }) => {
        if (rec.copy !== copy || !recording) return;
        this.deps.emit(eventOf(recording));
        const settled = recording.state === "done" || recording.state === "failed" || recording.state === "cancelled";
        if (settled && rec.total !== null && rec.poll) { clearInterval(rec.poll); rec.poll = null; }
      }, () => { if (rec.copy === copy) void this.moveInBackground(rec); });
    }, this.deps.pollMs ?? 400);
  }

  /** The copy vanished while nothing was calling (e.g. while transcribing): move without waiting for a call. */
  private async moveInBackground(rec: Pinned) {
    if (rec.copy && this.deps.isRegistered(rec.copy) && await answers(rec.copy.engine)) return;
    this.leave(rec, "went away");
    const backoff = this.deps.moveBackoffMs ?? ((attempt: number) => Math.min(30_000, 500 * 2 ** attempt));
    for (let attempt = 0; rec.needsMove && !rec.closed; attempt++) {
      try { await this.move(rec); } catch { await new Promise((resolve) => setTimeout(resolve, backoff(attempt))); }
    }
  }

  private checkCopies() {
    for (const rec of this.pinned.values()) {
      if (rec.copy && !this.deps.isRegistered(rec.copy)) void this.moveInBackground(rec);
    }
  }

  private close(rec: Pinned) {
    rec.closed = true;
    this.pinned.delete(rec.id);
    if (rec.poll) clearInterval(rec.poll);
    rec.poll = null;
    rec.parts.clear();
  }
}

async function answers(engine: DeviceEngine): Promise<boolean> {
  try { await engine.status({}); return true; } catch { return false; }
}

const capital = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);
