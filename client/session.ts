// One dictation from mic to text, without React or the DOM: the composer item drives it.
import { ChunkCutter, bytesToBase64, floatToPcm16, resampleTo16k } from "../shared/audio.ts";
import { pushLevel } from "./wave.ts";
import type { CloudFallbackInfo, DictationEventInfo, RecordingSummary } from "../shared/contracts.ts";

/** Where the text goes, fixed when recording stops (queue mode). */
export interface StopWhere { intent: "send" | "edit"; target: string }

export type Phase = "idle" | "starting" | "recording" | "transcribing" | "done" | "failed" | "error";

export interface SessionView {
  phase: Phase;
  id: string | null;
  /** Text so far (live while recording). */
  text: string;
  /** Seconds recorded. */
  seconds: number;
  level: number;
  /** The mic's recent levels, newest last: the live meter. Frozen once the mic stops. */
  levels: number[];
  /** Parts sent to the host so far (with `pending`, the transcribing progress). */
  parts: number;
  /** Parts still waiting: uploads plus the engine's queue. */
  pending: number;
  /** Plain words for "failed" and "error". */
  message: string | null;
  /** True once every chunk is on the server's disk. */
  saved: boolean;
  /** Send was pressed: the text goes to the agent when it's ready, not into the box. */
  sending: boolean;
  /** The "error" is a send that failed (the text went in the box), not the mic. */
  sendFailed: boolean;
  /** Why the recording stopped on its own (the phone locked, a call or another app took the mic); null when you stopped it. */
  ended: string | null;
  /** Plain words from the host, only when the cloud engine fell back to the local model (event `note`). */
  fallback: string | null;
  /** The same as data (event `cloudFallback`): the bar builds its words with `fallbackWords`. */
  cloudFallback: CloudFallbackInfo | null;
  /** The live text reads right to left (the cloud engine's language tags: mostly Hebrew); null: the page decides. */
  dir: "rtl" | "ltr" | null;
  /** True after an upload to the host failed, false again on the next one that gets there. */
  offline: boolean;
  /**
   * A part this device couldn't keep (no browser storage, or the write failed) hasn't reached the host yet: until it
   * does, a reload or a closed page would lose it. The bar never says "Saved on this device" then.
   */
  unsaved: boolean;
  /** Recordings whose parts are only on this device (a reload or a dropped connection); they go to the host by themselves. */
  local: LocalRecording[];
}

/**
 * Where a recording's text goes: the line's target key for the box it started from (`targetKey` in shared/contracts.ts),
 * kept with every part on this device so it survives a reload. Only the target, never the intent: a recording sent
 * after a reload always goes in the box to edit.
 */
export type Target = string | null;

export interface LocalRecording {
  id: string;
  seconds: number;
  /** When it was recorded (ms). */
  since: number;
  target: Target;
}

/** A part kept on this device until the host has it. */
export interface StoredChunk {
  host: string;
  id: string;
  /** The part's number, or HEAD for the recording's own record (no audio). */
  seq: number;
  pcm: Uint8Array;
  final: boolean;
  target?: Target;
  since?: number;
  /** On the HEAD record: how many parts the recording has so far, so a reload can finish it with the right total. */
  parts?: number;
  /** On the HEAD record: when the page recording it last said it's alive (its lease; LEASE_MS). */
  alive?: number;
  /** On the TAIL record: the part number this audio becomes (ignored once a part with that number exists). */
  at?: number;
}

/**
 * The record a recording keeps on this device from its first part until the host accepted its `finish` (or it was
 * cancelled). Each part is dropped once the host has it, so without this a drop between the last part and `finish`
 * left a reload nothing to finish (`every-part-is-kept-until-the-host-has-it`).
 */
export const HEAD = -1;
/**
 * The audio recorded since the last cut, rewritten every TAIL_MS while recording, so a crash with no warning (no page
 * hide) loses at most that long, never a whole part (`a-crash-loses-seconds-not-a-part`).
 */
export const TAIL = -2;
export const TAIL_MS = 3_000;
/**
 * A recording's lease: the page recording it rewrites its HEAD's `alive` every LEASE_MS / 3, and recover() in any other
 * tab leaves it alone until `alive` is LEASE_MS old (`recovery-never-takes-a-live-recording`).
 */
export const LEASE_MS = 15_000;

export type SendResult = { sent: true } | { sent: false; why: string };

export interface StopOptions {
  /**
   * Send the text instead of putting it in the box to edit. `{ sent: false, why }` keeps it in the box with a short
   * notice (the box holds something a plugin can't send); a throw does the same with the error.
   */
  send?: (text: string) => Promise<SendResult>;
}

export interface SessionApi {
  /** `stampedAt`: this renderer's clock at start (orders several hosts' lines as one; client/across.ts). */
  start(input: { id: string; stampedAt?: number; ageMs?: number }): Promise<RecordingSummary>;
  chunk(input: { id: string; seq: number; pcm: string }): Promise<{ seq: number }>;
  finish(input: { id: string; total: number; intent?: "send" | "edit"; target?: string }): Promise<RecordingSummary>;
  cancel(input: { id: string }): Promise<RecordingSummary>;
  retry(input: { id: string }): Promise<RecordingSummary>;
  inserted(input: { id: string }): Promise<RecordingSummary>;
  warm(input: Record<string, never>): Promise<{ ok: boolean; problem: string | null }>;
  /** Live audio for a recording the host streams to the cloud engine (`via: "cloud"`). Absent on older copies. */
  stream?(input: { id: string; at: number; pcm: string }): Promise<{ ok: boolean }>;
}

/** Live audio goes out in frames of this many samples (250 ms): the cloud engine's live text needs no part cut. */
export const LIVE_FRAME_SAMPLES = 4_000;

export interface Mic {
  stop(): void;
}

export interface SessionDeps {
  api: SessionApi;
  /**
   * Opens the mic: audio at any rate, and a 0–1 level. Throws plain words when it can't. `onEnded` says the mic
   * ended on its own (the phone locked, a call or another app took it, the permission went): plain words, or null
   * for a quiet end. It may come any time after the mic opens, even before any audio.
   */
  openMic(onAudio: (samples: Float32Array, rate: number) => void, onLevel: (level: number) => void, onEnded: (problem: string | null) => void): Promise<Mic>;
  mirror: {
    /** Keeps a part on this device. `false` (or a throw) when it couldn't: no browser storage, or the write failed. */
    put(chunk: StoredChunk): Promise<boolean | void>;
    drop(chunk: { host: string; id: string; seq: number }): Promise<void>;
    /** Every part still on this device for `host` (after a reload, a crash or a dropped connection). */
    pending?(host: string): Promise<StoredChunk[]>;
  };
  host: string;
  /** Puts the final text in the text box. Returns false when the box is gone. */
  insert(text: string): boolean;
  newId?: () => string;
  /** Wait before upload retry number `attempt`. */
  uploadBackoffMs?: (attempt: number) => number;
  now?: () => number;
  /** Tests: the lease length (LEASE_MS) and how often the tail is rewritten (TAIL_MS). */
  leaseMs?: number;
  tailMs?: number;
  /** No audio for this long while recording means the mic went quiet for good (a page back from the lock screen). */
  silentAfterMs?: number;
  /**
   * The recording queue: stop() hands the recording to the host's line (saved, transcribed in order, delivered by
   * whoever claims it: dictation.queue-watch / dictation.claim) and the session is free for the next one at once.
   * Without it, stop() waits for the text and inserts it, as before. A function decides per recording: one on this
   * Mac's copy takes the direct path until that copy's line is watched too (rendezvous v2).
   */
  queue?: boolean | ((id: string) => boolean);
  /** Queue mode: the box a recording that ends on its own goes to (as "edit"), or null for none. */
  endTarget?: () => string | null;
}

/** Said when the mic went quiet with no reason given. */
export const MIC_WENT_QUIET = "The mic stopped sending sound, so the recording stopped there. What you said is kept.";
/** Said when the page came back and the mic didn't (a phone's lock screen, a call, another app). */
export const MIC_TAKEN = "The recording stopped when the screen locked or another app took the mic. What you said is kept.";

const IDLE: SessionView = { phase: "idle", id: null, text: "", seconds: 0, level: 0, levels: [], parts: 0, pending: 0, message: null, saved: true, sending: false, sendFailed: false, ended: null, fallback: null, cloudFallback: null, dir: null, offline: false, unsaved: false, local: [] };

export function randomId(): string {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export class DictationSession {
  private view: SessionView = IDLE;
  private readonly listeners = new Set<() => void>();
  private mic: Mic | null = null;
  private cutter = new ChunkCutter();
  /** Live audio for the cloud engine, when the host streams this recording (`SessionApi.stream`). */
  private feed: { id: string; at: number; frames: Float32Array[]; size: number } | null = null;
  private seq = 0;
  private samples = 0;
  private uploads: Promise<void> = Promise.resolve();
  /** This recording's uploads; a recording handed to the line keeps its own until every part is on the host. */
  private track = { uploading: 0, handedOff: false };
  private get uploading(): number { return this.track.uploading; }
  private serverPending = 0;
  private finished = false;
  private generation = 0;
  private sender: StopOptions["send"] | null = null;
  /** The recording whose text Send is delivering right now. */
  private delivering: string | null = null;
  private silence = 0;
  private target: Target = null;
  private since = 0;
  private recovering = false;
  private local: LocalRecording[] = [];
  /**
   * Recordings handed to the line that the host hasn't accepted yet (`finish`). While the host can't be reached its
   * line can't list them, so the first failed upload or finish puts them in `local` (the bar's "Saved on this
   * device" note) until the host has them: the bar never goes blank over a recording (phone test A4, 12-16).
   */
  private handoffs = new Map<string, LocalRecording>();
  /** Recordings this page sent for an earlier one (reload, crash): their text goes after the box's draft. */
  private earlier = new Set<string>();
  /** Writes to this device, in order, never behind a network upload (a part reaches storage even while the host is unreachable). */
  private writes: Promise<unknown> = Promise.resolve();
  /** Recordings this page is still sending (live, or handed to the line), by their HEAD record: a recover() never takes them over. */
  private heads = new Map<string, StoredChunk>();
  private beat: ReturnType<typeof setInterval> | null = null;
  private tailAt = 0;
  /** Cancelled recordings: no write for them lands after Cancel cleared this device. */
  private cancelled = new Set<string>();
  /** Parts this device couldn't keep that haven't reached the host yet, per recording (SessionView.unsaved). */
  private unstored = new Map<string, number>();
  /** Recordings whose latest tail write failed: the audio since the last cut is only in memory (SessionView.unsaved). */
  private lostTails = new Set<string>();
  /** A recording skipped for another tab's fresh lease is looked at again once that lease runs out. */
  private recheck: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;

  private readonly deps: SessionDeps;
  constructor(deps: SessionDeps) { this.deps = deps; }

  get state(): SessionView { return this.view; }
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private set(patch: Partial<SessionView>) {
    this.view = { ...this.view, ...patch, pending: patch.pending ?? this.uploading + this.serverPending, saved: this.uploading === 0, unsaved: this.unstored.size > 0 || this.lostTails.size > 0, local: this.local };
    for (const listener of this.listeners) listener();
  }

  private backoff(attempt: number): number {
    return (this.deps.uploadBackoffMs ?? ((n: number) => Math.min(30_000, 500 * 2 ** n)))(attempt);
  }

  /** Keeps `chunk` on this device, after earlier writes and never after Cancel. Resolves whether it's stored. */
  private store(chunk: StoredChunk): Promise<boolean> {
    const done = this.writes.then(async () => {
      if (this.cancelled.has(chunk.id)) return false;
      try { return (await this.deps.mirror.put(chunk)) !== false; } catch { return false; }
    });
    this.writes = done;
    return done;
  }

  private now(): number { return (this.deps.now ?? Date.now)(); }

  /** Writes `id`'s HEAD record (its part count and lease) and keeps its lease alive while this page owns it. */
  private head(id: string, patch: Partial<StoredChunk>) {
    const base: StoredChunk = this.heads.get(id) ?? { host: this.deps.host, id, seq: HEAD, pcm: new Uint8Array(0), final: false, target: this.target, since: this.since, parts: 0 };
    const next = { ...base, ...patch, alive: this.now() };
    this.heads.set(id, next);
    void this.store(next);
    if (this.beat) return;
    const lease = this.deps.leaseMs ?? LEASE_MS;
    this.beat = setInterval(() => {
      if (!this.heads.size) { clearInterval(this.beat!); this.beat = null; return; }
      for (const [key, record] of this.heads) { const renewed = { ...record, alive: this.now() }; this.heads.set(key, renewed); void this.store(renewed); }
    }, Math.max(10, Math.round(lease / 3)));
    (this.beat as { unref?: () => void }).unref?.();
  }

  /** Everything this device keeps for `id`: once the host accepted its finish, or it was cancelled. */
  private async forget(id: string): Promise<void> {
    this.heads.delete(id);
    // What this device couldn't keep of it no longer matters: it's on the host, or it was cancelled.
    const lostParts = this.unstored.delete(id);
    const lostTail = this.lostTails.delete(id);
    if (lostParts || lostTail) this.set({});
    await this.writes;
    const parts = (await this.deps.mirror.pending?.(this.deps.host).catch(() => [])) ?? [];
    for (const part of parts) if (part.id === id) await this.deps.mirror.drop(part).catch(() => undefined);
    await this.deps.mirror.drop({ host: this.deps.host, id, seq: HEAD }).catch(() => undefined);
  }

  get busy(): boolean { return this.view.phase === "starting" || this.view.phase === "recording" || this.view.phase === "transcribing"; }
  /** Recording now (the mic is open or opening): the only thing that blocks a new start in queue mode. */
  get live(): boolean { return this.view.phase === "starting" || this.view.phase === "recording"; }
  /** Whether this recording goes to the line (queue mode) or waits for its text here (the direct path). */
  private queued(id: string): boolean {
    const queue = this.deps.queue;
    return typeof queue === "function" ? queue(id) : Boolean(queue);
  }

  async start(): Promise<void> {
    // Queue mode: only a live recording blocks, or a direct one still waiting for its text (its text has no line).
    if (this.deps.queue ? this.live || (this.view.phase === "transcribing" && this.view.id !== null && !this.queued(this.view.id)) : this.busy) return;
    const generation = ++this.generation;
    const id = (this.deps.newId ?? randomId)();
    this.target = this.deps.endTarget?.() ?? null;
    this.since = (this.deps.now ?? Date.now)();
    this.tailAt = this.since;
    // Its lease from the start, so another tab never takes it over, even before its first part.
    this.head(id, { parts: 0 });
    this.cutter = new ChunkCutter();
    this.seq = 0;
    this.samples = 0;
    this.track = { uploading: 0, handedOff: false };
    this.serverPending = 0;
    this.finished = false;
    this.sender = null;
    this.uploads = Promise.resolve();
    this.set({ ...IDLE, phase: "starting", id, offline: this.view.offline });
    void this.deps.api.warm({}).then((warm) => {
      if (!warm.ok && generation === this.generation && this.busy) this.set({ message: warm.problem });
    }).catch(() => undefined);
    try {
      const started = await this.deps.api.start({ id, stampedAt: Math.round((this.deps.now ?? Date.now)()) });
      this.feed = started.via === "cloud" && this.deps.api.stream ? { id, at: 0, frames: [], size: 0 } : null;
      let endedEarly: { problem: string | null } | null = null;
      let opened = false;
      const mic = await this.deps.openMic(
        (samples, rate) => this.onAudio(generation, samples, rate),
        (level) => { if (generation === this.generation && this.view.phase !== "transcribing") this.set({ level, levels: pushLevel(this.view.levels, level) }); },
        (problem) => { if (opened) void this.ended(generation, problem); else endedEarly = { problem }; },
      );
      opened = true;
      if (generation !== this.generation) { mic.stop(); return; }
      this.mic = mic;
      this.set({ phase: "recording" });
      this.watch(generation);
      if (endedEarly) await this.ended(generation, (endedEarly as { problem: string | null }).problem);
    } catch (error) {
      if (generation !== this.generation) return;
      this.set({ phase: "error", message: error instanceof Error ? error.message : String(error) });
      void this.release(id);
    }
  }

  /** A recording that ends with nothing to keep (cancelled, failed to start, no sound): gone here and on the host. */
  private async release(id: string): Promise<void> {
    // Marked first, so no queued write lands after the clear-out (forget waits for the writes already under way), and
    // its HEAD is out of `heads`, so no heartbeat keeps its lease alive.
    this.cancelled.add(id);
    await this.forget(id);
    await this.deps.api.cancel({ id }).catch(() => undefined);
  }

  /** The mic ended on its own: keep and transcribe what was said; with nothing said yet, it's an error. */
  private async ended(generation: number, problem: string | null): Promise<void> {
    if (generation !== this.generation || this.view.phase !== "recording") return;
    if (this.samples === 0) {
      const id = this.view.id;
      this.generation++;
      this.unwatch();
      this.mic?.stop();
      this.mic = null;
      this.set({ phase: "error", level: 0, message: problem ?? MIC_WENT_QUIET.replace(" What you said is kept.", "") });
      if (id) void this.release(id);
      return;
    }
    // A self-stop hands the text over as "edit" (to the box it started from), never "send".
    const target = this.deps.endTarget?.() ?? null;
    await this.stop({ ...(target ? { intent: "edit" as const, target } : {}), note: problem ?? MIC_WENT_QUIET });
  }

  /**
   * While recording, notice a mic that went quiet without saying so. Silence is counted in awake time only (each tick
   * adds at most two tick lengths), so a page frozen behind a phone's lock screen gets the full limit after it comes
   * back, for the mic to resume, before the recording stops.
   */
  private watch(generation: number) {
    this.unwatch();
    const limit = this.deps.silentAfterMs ?? 6_000;
    const now = this.deps.now ?? Date.now;
    const tick = Math.max(10, Math.min(1_000, limit / 4));
    let last = now();
    this.silence = 0;
    this.watchdog = setInterval(() => {
      if (generation !== this.generation || this.view.phase !== "recording") { this.unwatch(); return; }
      const at = now();
      this.silence += Math.min(at - last, tick * 2);
      last = at;
      if (this.silence >= limit) void this.ended(generation, MIC_WENT_QUIET);
    }, tick);
  }

  private unwatch() {
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
  }

  private onAudio(generation: number, samples: Float32Array, rate: number) {
    if (generation !== this.generation || this.view.phase !== "recording") return;
    this.silence = 0;
    const audio = resampleTo16k(samples, rate);
    this.samples += audio.length;
    if (this.feed) {
      this.feed.frames.push(audio);
      this.feed.size += audio.length;
      if (this.feed.size >= LIVE_FRAME_SAMPLES) this.sendFeed();
    }
    for (const chunk of this.cutter.push(audio)) this.send(chunk, false);
    // The audio not cut yet, on this device every TAIL_MS: a crash with no page hide loses seconds, never a part.
    const at = this.now();
    if (at - this.tailAt >= (this.deps.tailMs ?? TAIL_MS)) {
      this.tailAt = at;
      const rest = this.cutter.peek();
      if (rest.length > 1600) {
        const pcm16 = floatToPcm16(rest);
        const id = this.view.id!;
        void this.store({ host: this.deps.host, id, seq: TAIL, pcm: new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength), final: false, at: this.seq, target: this.target, since: this.since })
          .then((ok) => this.tailKept(id, ok));
      }
    }
    const seconds = Math.floor(this.samples / 16_000);
    if (seconds !== this.view.seconds) this.set({ seconds });
  }

  /**
   * Sends the live audio heard since the last frame. Best effort, never retried: the parts are the record and fill any
   * gap on the host, so a lost frame only delays the live text.
   */
  private sendFeed() {
    const feed = this.feed;
    if (!feed || !feed.size) return;
    const all = new Float32Array(feed.size);
    let at = 0;
    for (const frame of feed.frames) { all.set(frame, at); at += frame.length; }
    const pcm16 = floatToPcm16(all);
    void this.deps.api.stream?.({ id: feed.id, at: feed.at, pcm: bytesToBase64(new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength)) }).catch(() => undefined);
    feed.at += feed.size;
    feed.frames = [];
    feed.size = 0;
  }

  /** A tail write's result: a failed one is unsaved until a later tail or part write covers that audio. */
  private tailKept(id: string, ok: boolean) {
    if (this.cancelled.has(id) || ok === !this.lostTails.has(id)) return;
    if (ok) this.lostTails.delete(id); else this.lostTails.add(id);
    this.set({});
  }

  private send(samples: Float32Array, final: boolean) {
    const id = this.view.id!;
    const seq = this.seq++;
    const pcm16 = floatToPcm16(samples);
    const pcm = new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
    const chunk: StoredChunk = { host: this.deps.host, id, seq, pcm, final, target: this.target, since: this.since };
    const track = this.track;
    track.uploading++;
    this.set({ parts: this.seq });
    const backoff = this.deps.uploadBackoffMs ?? ((attempt: number) => Math.min(30_000, 500 * 2 ** attempt));
    // On this device now, never behind an earlier upload: while the host is unreachable every part (and the tail a
    // hiding page flushes) still reaches storage. The recording's own record keeps its part count until finish.
    this.head(id, { parts: this.seq });
    const stored = this.store(chunk);
    let kept = true;
    void stored.then((ok) => {
      if (this.cancelled.has(id)) return;
      // A part cut and kept holds the audio a failed tail write missed.
      if (ok) { this.tailKept(id, true); return; }
      kept = false;
      this.unstored.set(id, (this.unstored.get(id) ?? 0) + 1);
      this.set({});
    });
    // Uploads go one at a time, in order, and retry until the server has it.
    this.uploads = this.uploads.then(async () => {
      await stored;
      for (let attempt = 0; ; attempt++) {
        try {
          await this.deps.api.chunk({ id, seq, pcm: bytesToBase64(pcm) });
          break;
        } catch {
          // Cancelled or dismissed: stop (cancel dropped this device's copies too). Handed to the line: keep trying
          // until the host has it (never lose audio).
          if (!track.handedOff && (this.view.id !== id || this.view.phase === "idle")) return;
          this.unreachable(id);
          await new Promise((resolve) => setTimeout(resolve, backoff(attempt)));
        }
      }
      await this.deps.mirror.drop(chunk);
      if (!kept) {
        kept = true;
        const left = (this.unstored.get(id) ?? 0) - 1;
        if (left > 0) this.unstored.set(id, left); else this.unstored.delete(id);
      }
      track.uploading--;
      this.set({ offline: false });
    });
  }

  /**
   * The page may be about to freeze or go away (a phone's lock screen, another app, a closed tab): send what's still
   * only in memory as a part now, so it's on this device's disk (and on its way to the host) whatever happens next.
   */
  persist(): void {
    if (this.view.phase !== "recording") return;
    const rest = this.cutter.flush();
    if (rest && rest.length > 1600) this.send(rest, false);
  }

  /**
   * Stop recording. When the last part is transcribed the text goes in the box to edit, or is sent with `send`.
   * Queue mode: `intent` and `target` say where it goes, and the line delivers it in order. `note` says why it stopped
   * on its own (SessionView.ended); it stays until the next start() or dismiss().
   */
  async stop(options: StopOptions & Partial<StopWhere> & { note?: string } = {}): Promise<void> {
    const where: StopWhere | undefined = options.intent && options.target ? { intent: options.intent, target: options.target } : undefined;
    const note = options.note;
    if (this.view.phase === "starting") { await this.cancel(); return; }
    if (this.view.phase !== "recording") return;
    this.unwatch();
    this.sender = options.send ?? null;
    this.mic?.stop();
    this.mic = null;
    this.sendFeed();
    this.feed = null;
    const rest = this.cutter.flush();
    if (rest && rest.length > 1600) this.send(rest, true);
    const id = this.view.id!;
    const total = this.seq;
    if (this.queued(id)) {
      // The line has it from here: parts keep uploading in order (each already in IndexedDB), and the mic is free.
      const uploads = this.uploads;
      this.handoffs.set(id, { id, seconds: this.view.seconds, since: this.since, target: this.target });
      this.track.handedOff = true;
      this.generation++;
      this.set({ ...IDLE, ended: note ?? null });
      await uploads;
      // Handed to the line: ask until the host has it, whatever recording the session is on by then.
      for (let attempt = 0; ; attempt++) {
        try { await this.deps.api.finish({ id, total, ...(where ?? {}) }); this.reached(id); await this.forget(id); return; }
        catch { this.unreachable(id); await new Promise((resolve) => setTimeout(resolve, this.backoff(attempt))); }
      }
    }
    this.set({ phase: "transcribing", level: 0, sending: Boolean(this.sender), ended: note ?? null });
    await this.uploads;
    if (this.view.id !== id) return;
    // A dropped connection at Done is slow, never failed: ask until the host answers.
    this.finished = true;
    for (let attempt = 0; ; attempt++) {
      try {
        const summary = await this.deps.api.finish({ id, total, ...(where ?? {}) });
        void this.forget(id);
        if (this.view.offline) this.set({ offline: false });
        this.apply({ id, state: summary.state, text: summary.text, pending: summary.pending, ...(summary.error ? { error: summary.error } : {}) });
        return;
      } catch {
        if (this.view.id !== id || (this.view.phase as Phase) !== "transcribing") return;
        if (!this.view.offline) this.set({ offline: true });
        await new Promise((resolve) => setTimeout(resolve, this.backoff(attempt)));
      }
    }
  }

  /** The host can't be reached: a handed-off recording shows as kept on this device (`local`) until it has it. */
  private unreachable(id: string): void {
    const handoff = this.handoffs.get(id);
    if (handoff && !this.local.some((item) => item.id === id)) this.local = [...this.local, handoff];
    if (!this.view.offline || handoff) this.set({ offline: true });
  }

  /** The host accepted a handed-off recording: its line row takes over from the note. */
  private reached(id: string): void {
    this.handoffs.delete(id);
    if (!this.local.some((item) => item.id === id)) return;
    this.local = this.local.filter((item) => item.id !== id);
    this.set({ offline: this.local.length > 0 && this.view.offline });
  }

  async cancel(): Promise<void> {
    const id = this.view.id;
    this.feed = null;
    this.generation++;
    this.unwatch();
    this.mic?.stop();
    this.mic = null;
    this.set({ ...IDLE });
    if (!id) return;
    // Cancelled means gone from this device too, so a reload never sends it again.
    await this.release(id);
  }

  /**
   * True for a recording an earlier page left on this device. After a reload the cursor sits at the start of the
   * restored draft, so its text belongs after the draft, never at the cursor.
   */
  fromEarlierPage(id: string): boolean { return this.earlier.has(id); }

  /**
   * Sends parts left on this device by an earlier page (a reload, a crash, a dropped connection) to the host, in
   * order, until it has them all; then finishes it into the line as "edit" to the box it started from (its stored
   * target), so the line puts the text there when it's ready. Without a target it waits in Settings → Dictation.
   * Safe to call any time (page load, back online); the live recording's own parts are left to its own uploads.
   */
  async recover(): Promise<void> {
    if (this.recovering || !this.deps.mirror.pending) return;
    this.recovering = true;
    try {
      // Only what this page isn't sending itself (its live recording, one handed to the line).
      const parts = (await this.deps.mirror.pending(this.deps.host).catch(() => [])).filter((part) => !this.heads.has(part.id) && !this.cancelled.has(part.id));
      // Another tab's live recording: its lease is fresh, so it's left to that tab.
      const now = this.now();
      const lease = this.deps.leaseMs ?? LEASE_MS;
      const leases = parts.filter((part) => part.seq === HEAD && part.alive !== undefined && now - part.alive < lease);
      const live = new Set(leases.map((part) => part.id));
      for (let i = parts.length - 1; i >= 0; i--) if (live.has(parts[i]!.id)) parts.splice(i, 1);
      // If that tab dies, its recording is this page's once the lease runs out: look again then, not at the next load.
      if (leases.length) this.recheckAt(Math.min(...leases.map((part) => part.alive! + lease)) - now + 1);
      const byId = new Map<string, StoredChunk[]>();
      for (const part of parts) byId.set(part.id, [...(byId.get(part.id) ?? []), part]);
      this.local = [...this.local.filter((item) => this.handoffs.has(item.id)), ...[...byId].map(([id, list]) => ({
        id,
        seconds: Math.round(list.reduce((sum, part) => sum + (part.seq < 0 ? 0 : part.pcm.byteLength / 2), 0) / 16_000),
        since: list.find((part) => part.since)?.since ?? 0,
        target: list.find((part) => part.target)?.target ?? null,
      }))];
      this.set({});
      const backoff = this.deps.uploadBackoffMs ?? ((attempt: number) => Math.min(30_000, 500 * 2 ** attempt));
      for (const [id, list] of byId) {
        this.earlier.add(id);
        const head = list.find((part) => part.seq === HEAD);
        const audio = list.filter((part) => part.seq >= 0).sort((a, b) => a.seq - b.seq);
        // The total: the head's count (parts the host may already have), or past the last part kept here.
        let total = Math.max(head?.parts ?? 0, (audio[audio.length - 1]?.seq ?? -1) + 1);
        // The tail written since the last cut becomes the next part, unless a part already took its number.
        const tail = list.find((part) => part.seq === TAIL);
        // It keeps its own number: a stale count (a HEAD write that failed) never renumbers it onto a part the host has.
        if (tail && (tail.at ?? -1) >= total) { audio.push({ ...tail, seq: tail.at! }); total = tail.at! + 1; }
        if (total === 0) { await this.forget(id); this.local = this.local.filter((item) => item.id !== id); this.set({}); continue; }
        for (let attempt = 0; ; attempt++) {
          try {
            await this.deps.api.start({ id });
            for (const part of audio) {
              await this.deps.api.chunk({ id, seq: part.seq, pcm: bytesToBase64(part.pcm) });
              // The tail's own record goes with the rest once the host accepted finish (forget).
              if (part !== audio[audio.length - 1] || !tail || part.seq !== total - 1 || part.pcm !== tail.pcm) await this.deps.mirror.drop(part);
            }
            // Whatever state the old page left it in: the host transcribes every part it has, and the line delivers.
            const target = this.local.find((item) => item.id === id)?.target ?? null;
            await this.deps.api.finish({ id, total, ...(target ? { intent: "edit" as const, target } : {}) });
            await this.forget(id);
            break;
          } catch {
            if (!this.view.offline) this.set({ offline: true });
            await new Promise((resolve) => setTimeout(resolve, backoff(attempt)));
          }
        }
        this.local = this.local.filter((item) => item.id !== id);
        this.set({ offline: false });
      }
    } finally {
      this.recovering = false;
    }
  }

  private recheckAt(delay: number) {
    if (this.recheck) clearTimeout(this.recheck);
    this.recheck = setTimeout(() => { this.recheck = null; void this.recover(); }, Math.max(10, delay));
    (this.recheck as { unref?: () => void }).unref?.();
  }

  async retry(): Promise<void> {
    const id = this.view.id;
    if (!id) return;
    this.set({ phase: "transcribing", message: null });
    try {
      const summary = await this.deps.api.retry({ id });
      this.finished = true;
      this.apply({ id, state: summary.state, text: summary.text, pending: summary.pending, ...(summary.error ? { error: summary.error } : {}) });
    } catch (error) {
      this.set({ phase: "failed", message: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Clears a finished bar, and the note on why the mic ended. */
  dismiss(): void {
    if (this.busy) { if (this.view.ended) this.set({ ended: null }); return; }
    this.generation++;
    this.set({ ...IDLE });
  }

  /** An event from the server's watch subscription (or a summary). */
  apply(event: DictationEventInfo): void {
    if (event.id !== this.view.id) return;
    // The text is on its way to the agent: a second copy of the event (two watches) must not put it in the box too.
    if (event.id === this.delivering) return;
    this.serverPending = event.pending;
    if (event.state === "cancelled") return;
    if (event.note && event.note !== this.view.fallback) this.set({ fallback: event.note });
    if (event.dir && event.dir !== this.view.dir) this.set({ dir: event.dir });
    if (event.cloudFallback && JSON.stringify(event.cloudFallback) !== JSON.stringify(this.view.cloudFallback)) this.set({ cloudFallback: event.cloudFallback });
    if (event.state === "failed" && this.finished) {
      // A Retry later puts the text in the box: it never sends on its own.
      this.sender = null;
      this.set({ phase: "failed", sending: false, text: event.text, message: event.error ?? "The engine couldn't transcribe it." });
      return;
    }
    if (event.state === "done" && this.finished && this.view.phase === "transcribing") {
      const text = event.text.trim();
      const id = event.id;
      // A note on why the mic ended stays until the next start() or dismiss(), so the bar can still say it.
      const ended = this.view.ended;
      if (!text) { this.set({ ...IDLE, ended }); void this.deps.api.inserted({ id }).catch(() => undefined); return; }
      const send = this.sender;
      this.sender = null;
      if (send) { void this.deliver(id, text, send); return; }
      if (this.deps.insert(text)) {
        void this.deps.api.inserted({ id }).catch(() => undefined);
        this.set({ ...IDLE, ended });
      } else {
        this.set({ phase: "done", text, message: "The text box closed before the text was ready. It's in Settings → Dictation." });
      }
      return;
    }
    this.set({ text: event.text });
  }

  /** Send the text; if that fails it goes in the box instead, so it's never lost. */
  private async deliver(id: string, text: string, send: (text: string) => Promise<SendResult>): Promise<void> {
    this.delivering = id;
    try {
      await this.deliverOnce(id, text, send);
    } finally {
      this.delivering = null;
    }
  }

  private async deliverOnce(id: string, text: string, send: (text: string) => Promise<SendResult>): Promise<void> {
    try {
      const result = await send(text);
      if (!result.sent) {
        if (this.view.id !== id) return;
        if (this.deps.insert(text)) {
          void this.deps.api.inserted({ id }).catch(() => undefined);
          this.set({ phase: "done", sending: false, text, message: result.why });
        } else {
          this.set({ phase: "done", sending: false, text, message: "The text box closed before the text was ready. It's in Settings → Dictation." });
        }
        return;
      }
    } catch (error) {
      if (this.view.id !== id) return;
      const why = (error instanceof Error ? error.message : String(error)).replace(/\.?$/, ".");
      if (this.deps.insert(text)) {
        void this.deps.api.inserted({ id }).catch(() => undefined);
        this.set({ phase: "error", sending: false, sendFailed: true, message: `Couldn't send: ${why} The text is in the message box.` });
      } else {
        this.set({ phase: "done", sending: false, text, message: `Couldn't send: ${why} The text is in Settings → Dictation.` });
      }
      return;
    }
    void this.deps.api.inserted({ id }).catch(() => undefined);
    if (this.view.id === id) this.set({ ...IDLE, ended: this.view.ended });
  }
}
