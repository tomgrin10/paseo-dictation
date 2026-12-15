// One dictation from mic to text, without React or the DOM: the composer item drives it.
import { ChunkCutter, bytesToBase64, floatToPcm16, resampleTo16k } from "../shared/audio.ts";
import { pushLevel } from "./wave.ts";
import type { DictationEventInfo, RecordingSummary } from "../shared/contracts.ts";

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
}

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
}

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
  mirror: { put(chunk: { host: string; id: string; seq: number; pcm: Uint8Array; final: boolean }): Promise<void>; drop(chunk: { host: string; id: string; seq: number }): Promise<void> };
  host: string;
  /** Puts the final text in the text box. Returns false when the box is gone. */
  insert(text: string): boolean;
  newId?: () => string;
  /** Wait before upload retry number `attempt`. */
  uploadBackoffMs?: (attempt: number) => number;
  now?: () => number;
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

const IDLE: SessionView = { phase: "idle", id: null, text: "", seconds: 0, level: 0, levels: [], parts: 0, pending: 0, message: null, saved: true, sending: false, sendFailed: false, ended: null };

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
  private watchdog: ReturnType<typeof setInterval> | null = null;

  private readonly deps: SessionDeps;
  constructor(deps: SessionDeps) { this.deps = deps; }

  get state(): SessionView { return this.view; }
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private set(patch: Partial<SessionView>) {
    this.view = { ...this.view, ...patch, pending: patch.pending ?? this.uploading + this.serverPending, saved: this.uploading === 0 };
    for (const listener of this.listeners) listener();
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
    this.cutter = new ChunkCutter();
    this.seq = 0;
    this.samples = 0;
    this.track = { uploading: 0, handedOff: false };
    this.serverPending = 0;
    this.finished = false;
    this.sender = null;
    this.uploads = Promise.resolve();
    this.set({ ...IDLE, phase: "starting", id });
    void this.deps.api.warm({}).then((warm) => {
      if (!warm.ok && generation === this.generation && this.busy) this.set({ message: warm.problem });
    }).catch(() => undefined);
    try {
      await this.deps.api.start({ id, stampedAt: Math.round((this.deps.now ?? Date.now)()) });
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
      void this.deps.api.cancel({ id }).catch(() => undefined);
    }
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
      if (id) void this.deps.api.cancel({ id }).catch(() => undefined);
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
    for (const chunk of this.cutter.push(audio)) this.send(chunk, false);
    const seconds = Math.floor(this.samples / 16_000);
    if (seconds !== this.view.seconds) this.set({ seconds });
  }

  private send(samples: Float32Array, final: boolean) {
    const id = this.view.id!;
    const seq = this.seq++;
    const pcm16 = floatToPcm16(samples);
    const pcm = new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
    const chunk = { host: this.deps.host, id, seq, pcm, final };
    const track = this.track;
    track.uploading++;
    this.set({ parts: this.seq });
    const backoff = this.deps.uploadBackoffMs ?? ((attempt: number) => Math.min(30_000, 500 * 2 ** attempt));
    // The browser copy first; uploads go one at a time, in order, and retry until the server has it.
    this.uploads = this.uploads.then(async () => {
      await this.deps.mirror.put(chunk);
      for (let attempt = 0; ; attempt++) {
        try {
          await this.deps.api.chunk({ id, seq, pcm: bytesToBase64(pcm) });
          break;
        } catch {
          // Cancelled or dismissed: stop. Handed to the line: keep trying until the host has it (never lose audio).
          if (!track.handedOff && (this.view.id !== id || this.view.phase === "idle")) return;
          await new Promise((resolve) => setTimeout(resolve, backoff(attempt)));
        }
      }
      await this.deps.mirror.drop(chunk);
      track.uploading--;
      if (track === this.track) this.set({});
    });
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
    const rest = this.cutter.flush();
    if (rest && rest.length > 1600) this.send(rest, true);
    const id = this.view.id!;
    const total = this.seq;
    if (this.queued(id)) {
      // The line has it from here: parts keep uploading in order (each already in IndexedDB), and the mic is free.
      const uploads = this.uploads;
      this.track.handedOff = true;
      this.generation++;
      this.set({ ...IDLE, ended: note ?? null });
      await uploads;
      await this.deps.api.finish({ id, total, ...(where ?? {}) });
      return;
    }
    this.set({ phase: "transcribing", level: 0, sending: Boolean(this.sender), ended: note ?? null });
    await this.uploads;
    if (this.view.id !== id) return;
    try {
      this.finished = true;
      const summary = await this.deps.api.finish({ id, total, ...(where ?? {}) });
      this.apply({ id, state: summary.state, text: summary.text, pending: summary.pending, ...(summary.error ? { error: summary.error } : {}) });
    } catch (error) {
      this.sender = null;
      this.set({ phase: "failed", sending: false, message: `${error instanceof Error ? error.message : String(error)} Your recording is saved.` });
    }
  }

  async cancel(): Promise<void> {
    const id = this.view.id;
    this.generation++;
    this.unwatch();
    this.mic?.stop();
    this.mic = null;
    this.set({ ...IDLE });
    if (id) await this.deps.api.cancel({ id }).catch(() => undefined);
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
