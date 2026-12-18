// The dictation core: saved recordings, a FIFO transcription queue and the retention rules.
// Imports only node: modules and its own files, never Paseo, so it can move to the plugin kit as is.
import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isSilent, pcm16ToWav } from "../../shared/audio.ts";
import { END_TIMEOUT_MS, UNNAMED, fallbackNote, type CloudFallback, type CloudStream, type CloudText, type LiveEngine, type UsageLine } from "./cloud.ts";
import { lineOrder, queueItems, type Claim, type QueueFallback, type QueueIntent, type QueueItem } from "./queue.ts";

export type { QueueFallback, QueueIntent, QueueItem, QueueState } from "./queue.ts";

export type RecordingState = "recording" | "transcribing" | "done" | "failed" | "cancelled";
export type ChunkState = "pending" | "done" | "failed";

export interface ChunkInfo {
  seq: number;
  bytes: number;
  state: ChunkState;
  text: string;
  attempts: number;
  error?: string;
}

export interface Recording {
  id: string;
  createdAt: number;
  updatedAt: number;
  state: RecordingState;
  /** Set by finish(): how many chunks the recording has. */
  total: number | null;
  chunks: ChunkInfo[];
  /** The text so far (partial while recording or transcribing, final when done). */
  text: string;
  error?: string;
  /** When the text reached a text box. Retention counts from here. */
  insertedAt?: number;
  cancelledAt?: number;
  /** Where it came from, like "composer" or a socket client's name. */
  source: string;
  /** When it joined the line (start, or its last Retry): the engine and deliveries follow this order. */
  queuedAt?: number;
  /**
   * The caller's own clock at start (a client's renderer). Two hosts' clocks can disagree, so a client that shows
   * several hosts' lines as one orders them by this; `createdAt` stays the host's own clock.
   */
  stampedAt?: number;
  /** Set at stop: Send or Edit, and where the text goes (persisted, so any window delivers it). */
  intent?: QueueIntent;
  target?: string;
  /** Why a Send became an Edit. */
  fallback?: QueueFallback;
  /** Left the line without being delivered (its box is gone, or X on the row); it stays in Settings. */
  parkedAt?: number;
  /** "caller": whoever started it hands the text over itself (Paseo's own dictation through the endpoint), so it
   *  never joins the delivery queue, even after a failure or a Retry. Default: the queue delivers it. */
  delivery?: "queue" | "caller";
  /** Streaming to the cloud engine (`live`): its parts wait for the cloud's text, not the local model. */
  via?: "cloud";
  /** Plain words for the bar: set only when the cloud engine fell back to the local model. */
  note?: string;
  /** The same as data, for the bar's words (`fallbackWords`). */
  cloudFallback?: CloudFallback;
  /** From the cloud's per-word language tags: the text reads right to left (mostly Hebrew). */
  dir?: "rtl" | "ltr";
}

export interface DictationEvent {
  id: string;
  state: RecordingState;
  text: string;
  error?: string;
  /** Chunks still waiting for the engine. */
  pending: number;
  note?: string;
  cloudFallback?: CloudFallback;
  dir?: "rtl" | "ltr";
}

export interface Engine {
  transcribe(pcm: Uint8Array): Promise<string>;
}

export interface DictationCoreOptions {
  /** Holds recordings/<id>/{meta.json,NNNN.pcm}. */
  root: string;
  engine: Engine;
  /** The cloud engine, when one is set up (cloud.ts): it streams each new recording, and the local model is its fallback. */
  live?: LiveEngine;
  /** One line per closed cloud stream (what it used), for the cost page and the spend cap. */
  onUsage?: (line: UsageLine) => void;
  now?: () => number;
  /** Wait before retry number `attempt` (1-based). */
  backoffMs?: (attempt: number) => number;
  /** How long a claim to deliver holds without `markInserted` before the item is deliverable again. */
  leaseMs?: number;
  /** Engine attempts per chunk before the recording shows as failed (Retry starts over). */
  maxAttempts?: number;
  /** How long inserted or cancelled audio is kept. */
  retentionMs?: number;
  log?: (message: string) => void;
}

/** One recording streaming to the cloud engine. Offsets are in bytes of 16 kHz PCM16. */
interface Live {
  id: string;
  stream: Promise<CloudStream>;
  final: string;
  partial: string;
  /** The final words with where each ends (ms), to keep the cloud's words for whole parts after a drop. */
  finalTokens: { text: string; endMs: number }[];
  /** Audio written to the stream so far, from the start: it always gets the audio in order, with no gaps. */
  fed: number;
  /** Audio that arrived ahead of a gap, by offset, until the gap fills. */
  held: Map<number, Uint8Array>;
  /** Parts not fed yet, by seq. */
  parts: Map<number, Uint8Array>;
  /** Writes and the end, in order. */
  chain: Promise<void>;
  ending: boolean;
  /** While waiting for the final text: restarts the end deadline (any answer from the provider is progress). */
  answered?: () => void;
  /** When the stream was opened (the metered seconds count from here), and what it's for. */
  openedAt: number;
  kind: UsageLine["kind"];
}

export const RETENTION_MS = 24 * 3_600_000;
/** A positive whole number of ms since 1970, or it isn't kept. */
const validStamp = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** At most a week back. */
const validAge = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 7 * 86_400_000;

/** A window that claimed an item and went away (reload, closed laptop) holds the line for at most this long. */
export const LEASE_MS = 30_000;
const ID = /^[A-Za-z0-9_-]{6,64}$/;
const chunkFile = (seq: number) => `${String(seq).padStart(4, "0")}.pcm`;

export function defaultBackoffMs(attempt: number): number {
  return Math.min(60_000, 1000 * 2 ** (attempt - 1));
}

function setFallback(rec: Recording, fallback: CloudFallback) {
  rec.cloudFallback = fallback;
  rec.note = fallbackNote(fallback);
}

/** m:ss for a place in a recording. */
function clock(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function joinText(parts: string[]): string {
  return parts.map((part) => part.trim()).filter(Boolean).join(" ");
}

export interface DictationCore {
  ready(): Promise<void>;
  /**
   * `ageMs`: how long ago the caller started it, on the caller's own clock (a recording moved here from another host).
   * It joins the line where it would have, in this host's clock, whatever the two clocks say.
   */
  start(input?: { id?: string; source?: string; stampedAt?: number; ageMs?: number; delivery?: "queue" | "caller" }): Promise<Recording>;
  addChunk(id: string, seq: number, pcm: Uint8Array): Promise<{ seq: number }>;
  /**
   * Live audio while recording (`at`: its first sample's offset), for the cloud engine's live text. Not saved: the
   * parts are the record, and they fill any gap. Ignored for a recording not streaming.
   */
  stream(id: string, at: number, pcm: Uint8Array): Promise<void>;
  finish(id: string, total: number, where?: { intent?: QueueIntent; target?: string }): Promise<Recording>;
  cancel(id: string): Promise<Recording>;
  retry(id: string): Promise<Recording>;
  markInserted(id: string): Promise<Recording>;
  remove(id: string): Promise<void>;
  get(id: string): Recording | undefined;
  list(): Recording[];
  wav(id: string): Promise<Uint8Array>;
  subscribe(id: string | null, listener: (event: DictationEvent) => void): () => void;
  sweep(): Promise<string[]>;
  /** Chunks waiting for the engine, across recordings. */
  queued(): number;
  /** The line: stopped recordings not yet delivered, oldest first. */
  queue(): QueueItem[];
  /** Every change to the line, as the whole line. */
  subscribeQueue(listener: (items: QueueItem[]) => void): () => void;
  /**
   * The one gate for delivering: ok only when the item is deliverable (ready, and nothing earlier in line goes to the
   * same target) and no one else holds a live claim. The claim lasts `leaseMs`; the same owner may claim again.
   */
  claim(id: string, owner: string): { ok: boolean; reason?: "not-ready" | "earlier-first" | "claimed" | "gone" };
  /** Drops every claim this owner holds (its connection closed). */
  release(owner: string): void;
  /** Send fell back to Edit: the reason is kept on the item and its intent becomes "edit". */
  fallback(id: string, reason: QueueFallback): Promise<Recording>;
  /** Leaves the line undelivered (box gone, or X); the recording stays in Settings. */
  park(id: string): Promise<Recording>;
  close(): Promise<void>;
}

export function createDictationCore(options: DictationCoreOptions): DictationCore {
  const now = options.now ?? Date.now;
  const backoff = options.backoffMs ?? defaultBackoffMs;
  const maxAttempts = options.maxAttempts ?? 5;
  const retention = options.retentionMs ?? RETENTION_MS;
  const log = options.log ?? (() => undefined);
  const base = join(options.root, "recordings");
  const recordings = new Map<string, Recording>();
  const listeners = new Set<{ id: string | null; fn: (event: DictationEvent) => void }>();
  const queue: { id: string; seq: number }[] = [];
  const queueListeners = new Set<(items: QueueItem[]) => void>();
  const claims = new Map<string, Claim>();
  const leaseMs = options.leaseMs ?? LEASE_MS;
  let working = false;
  let closed = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const writes = new Map<string, Promise<void>>();
  /** Recordings streaming to the cloud engine right now. */
  const lives = new Map<string, Live>();
  const endTimeout = options.live?.endTimeoutMs ?? END_TIMEOUT_MS;

  const dirOf = (id: string) => {
    if (!ID.test(id)) throw new Error("That recording id isn't valid.");
    return join(base, id);
  };

  async function save(rec: Recording): Promise<void> {
    rec.updatedAt = now();
    const previous = writes.get(rec.id) ?? Promise.resolve();
    const next = previous.then(async () => {
      if (!recordings.has(rec.id)) return;
      const dir = dirOf(rec.id);
      const tmp = join(dir, `meta.json.${process.pid}.tmp`);
      await writeFile(tmp, JSON.stringify(rec, null, 2));
      await rename(tmp, join(dir, "meta.json"));
    });
    writes.set(rec.id, next.catch(() => undefined));
    await next;
  }

  function emit(rec: Recording) {
    const event: DictationEvent = {
      id: rec.id,
      state: rec.state,
      text: rec.text,
      pending: rec.chunks.filter((chunk) => chunk.state === "pending").length,
      ...(rec.error ? { error: rec.error } : {}),
      ...(rec.note ? { note: rec.note } : {}),
      ...(rec.cloudFallback ? { cloudFallback: rec.cloudFallback } : {}),
      ...(rec.dir ? { dir: rec.dir } : {}),
    };
    for (const listener of listeners) if (listener.id === null || listener.id === rec.id) {
      try { listener.fn(event); } catch (error) { log(`listener: ${(error as Error).message}`); }
    }
    emitQueue();
  }

  function emitQueue() {
    if (!queueListeners.size) return;
    const items = queueItems(recordings.values(), claims, now());
    for (const listener of queueListeners) {
      try { listener(items); } catch (error) { log(`queue listener: ${(error as Error).message}`); }
    }
  }

  function settle(rec: Recording) {
    const ordered = [...rec.chunks].sort((a, b) => a.seq - b.seq);
    rec.chunks = ordered;
    const live = lives.get(rec.id);
    rec.text = live ? joinText([live.final, live.partial]) : joinText(ordered.filter((chunk) => chunk.state === "done").map((chunk) => chunk.text));
    if (rec.state === "cancelled" || rec.state === "recording") return;
    const failed = ordered.find((chunk) => chunk.state === "failed");
    const all = rec.total !== null && ordered.length >= rec.total && ordered.every((chunk) => chunk.state === "done");
    if (failed) {
      rec.state = "failed";
      rec.error = failed.error ?? "The engine couldn't transcribe part of it.";
    } else if (all) {
      rec.state = "done";
      delete rec.error;
    } else {
      rec.state = "transcribing";
      delete rec.error;
    }
  }

  function require(id: string): Recording {
    dirOf(id);
    const rec = recordings.get(id);
    if (!rec) throw new Error("That recording doesn't exist (it may have been deleted).");
    return rec;
  }

  async function pump() {
    if (working || closed) return;
    working = true;
    try {
      while (queue.length && !closed) {
        const job = queue.splice(nextJob(), 1)[0]!;
        const rec = recordings.get(job.id);
        const chunk = rec?.chunks.find((item) => item.seq === job.seq);
        if (!rec || !chunk || chunk.state !== "pending" || rec.state === "cancelled") continue;
        try {
          const pcm = new Uint8Array(await readFile(join(dirOf(rec.id), chunkFile(chunk.seq))));
          chunk.attempts++;
          const text = isSilent(pcm) ? "" : await options.engine.transcribe(pcm);
          if (closed) return;
          if (!recordings.has(rec.id)) continue;
          chunk.text = text.trim();
          chunk.state = "done";
          delete chunk.error;
        } catch (error) {
          if (closed) return;
          const message = error instanceof Error ? error.message : String(error);
          chunk.error = message;
          if (chunk.attempts >= maxAttempts) {
            chunk.state = "failed";
            log(`recording ${rec.id} chunk ${chunk.seq} failed after ${chunk.attempts} attempts: ${message}`);
          } else {
            const timer = setTimeout(() => {
              timers.delete(timer);
              queue.unshift({ id: rec.id, seq: chunk.seq });
              void pump();
            }, backoff(chunk.attempts));
            timers.add(timer);
          }
        }
        settle(rec);
        await save(rec).catch((error) => log(`save ${rec.id}: ${error.message}`));
        emit(rec);
      }
    } finally {
      working = false;
    }
  }

  /** The next part for the engine: the oldest recording in line first, its parts in order. */
  function nextJob(): number {
    let best = 0;
    const key = (job: { id: string; seq: number }) => { const rec = recordings.get(job.id); return rec ? lineOrder(rec) : -Infinity; };
    for (let i = 1; i < queue.length; i++) {
      const a = queue[i]!, b = queue[best]!;
      if (key(a) < key(b) || (key(a) === key(b) && a.id === b.id && a.seq < b.seq)) best = i;
    }
    return best;
  }

  function enqueue(id: string, seq: number) {
    if (lives.has(id)) return;
    if (!queue.some((job) => job.id === id && job.seq === seq)) queue.push({ id, seq });
    void pump();
  }

  /** Starts streaming a new recording when a cloud engine is set up; otherwise the local model has it, as before. */
  function openLive(rec: Recording, kind: UsageLine["kind"] = "dictation"): boolean {
    let stream: Promise<CloudStream> | null;
    try {
      stream = options.live?.open({ onText: (text) => heard(rec.id, text), onError: () => fallBack(rec.id) }) ?? null;
    } catch {
      stream = Promise.reject(new Error("open failed"));
    }
    if (!stream) {
      const why = options.live?.why?.();
      if (why) setFallback(rec, why);
      return false;
    }
    const live: Live = { id: rec.id, stream, final: "", partial: "", finalTokens: [], fed: 0, held: new Map(), parts: new Map(), chain: Promise.resolve(), ending: false, openedAt: Date.now(), kind };
    stream.catch(() => fallBack(rec.id));
    lives.set(rec.id, live);
    rec.via = "cloud";
    delete rec.note;
    delete rec.cloudFallback;
    return true;
  }

  function heard(id: string, text: CloudText) {
    const live = lives.get(id);
    const rec = recordings.get(id);
    if (!live || !rec) return;
    live.final = text.final;
    live.partial = text.partial;
    if (text.finalTokens) live.finalTokens = text.finalTokens;
    if (text.dir) rec.dir = text.dir;
    live.answered?.();
    settle(rec);
    emit(rec);
  }

  /** Runs `step` after the stream's earlier steps; any failure hands the recording to the local model. */
  function then(live: Live, step: (stream: CloudStream) => unknown) {
    live.chain = live.chain.then(async () => {
      if (lives.get(live.id) !== live) return;
      await step(await live.stream);
    }).catch(() => fallBack(live.id));
  }

  function feed(live: Live, offset: number, pcm: Uint8Array) {
    const end = offset + pcm.length;
    if (end <= live.fed) return;
    if (offset > live.fed) { live.held.set(offset, pcm); return; }
    const piece = pcm.subarray(live.fed - offset);
    live.fed = end;
    then(live, (stream) => stream.write(piece));
    for (const [at, held] of [...live.held]) {
      if (at > live.fed) continue;
      live.held.delete(at);
      feed(live, at, held);
    }
  }

  /** Feeds the parts in order, from the first, as far as they're here. */
  function feedParts(rec: Recording, live: Live) {
    let offset = 0;
    for (let seq = 0; ; seq++) {
      const chunk = rec.chunks.find((item) => item.seq === seq);
      if (!chunk) return;
      const pcm = live.parts.get(seq);
      if (pcm) { feed(live, offset, pcm); live.parts.delete(seq); } else if (offset + chunk.bytes > live.fed) return;
      offset += chunk.bytes;
    }
  }

  /** Once every part is in and streamed, asks for the whole text; no answer in time and the local model takes over. */
  function maybeEnd(rec: Recording) {
    const live = lives.get(rec.id);
    if (!live || live.ending || rec.total === null) return;
    const parts = rec.chunks.filter((chunk) => chunk.seq < rec.total!);
    if (parts.length < rec.total || live.fed < parts.reduce((sum, chunk) => sum + chunk.bytes, 0)) return;
    live.ending = true;
    then(live, async (stream) => {
      const ended = stream.end();
      // The deadline is the provider's silence (AGENTS.md "The cloud engine"): it starts only once the adapter has sent
      // every byte (Soniox paces audio to real time, so a note handed over at once leaves over its whole length), and
      // each answer restarts it. Before, it ran from the hand-over and dropped every note longer than ~15 s (12-18).
      await Promise.race([stream.sent?.(), ended.then(() => undefined, () => undefined)]);
      const text = await new Promise<string>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stop = () => { clearTimeout(timer); live.answered = undefined; };
        live.answered = () => {
          clearTimeout(timer);
          timer = setTimeout(() => { stop(); reject(new Error("no answer")); }, endTimeout);
          timer.unref?.();
        };
        live.answered();
        ended.then((value) => { stop(); resolve(value); }, (error: Error) => { stop(); reject(error); });
      });
      if (lives.get(rec.id) !== live || !recordings.has(rec.id)) return;
      heardAll(rec, live, text);
    });
  }

  function heardAll(rec: Recording, live: Live, text: string) {
    // No words for audio it was sent: never an empty done for speech (12-16). The local model listens to every part;
    // only if it hears nothing too is the recording empty.
    if (!text.trim() && rec.chunks.some((chunk) => chunk.bytes > 0)) { fallBack(live.id, "empty"); return; }
    closeLive(live.id, "ok");
    const ordered = [...rec.chunks].sort((a, b) => a.seq - b.seq);
    ordered.forEach((chunk, index) => { chunk.state = "done"; chunk.text = index === 0 ? text.trim() : ""; chunk.attempts++; delete chunk.error; });
    settle(rec);
    void save(rec).catch((error) => log(`save ${rec.id}: ${error.message}`)).then(() => emit(rec));
  }

  /** Closes a recording's stream and reports what it used (a stream that never opened used nothing). */
  function closeLive(id: string, outcome: UsageLine["outcome"] = "ok") {
    const live = lives.get(id);
    if (!live) return;
    lives.delete(id);
    void live.stream.then((stream) => {
      stream.close();
      report(live, stream, outcome);
    }, () => undefined);
  }

  function report(live: Live, stream: CloudStream, outcome: UsageLine["outcome"]) {
    if (!options.onUsage) return;
    const endedAt = Date.now();
    let used = null;
    try { used = stream.usage?.() ?? null; } catch { /* metered instead */ }
    const line: UsageLine = {
      v: 1,
      id: live.id,
      provider: stream.meta?.provider ?? "unknown",
      model: stream.meta?.model ?? "unknown",
      kind: live.kind,
      outcome,
      at: new Date(endedAt).toISOString(),
      seconds: used ? used.seconds : Math.max(0, (endedAt - live.openedAt) / 1000),
      source: used ? used.source : "metered",
      ...(used?.tokens ? { tokens: used.tokens } : {}),
    };
    try { options.onUsage(line); } catch (error) { log(`usage: ${(error as Error).message}`); }
  }

  /**
   * The cloud engine stopped (refused, dropped, no answer). Its final words for whole parts stay; the parts after go
   * to the local model, so the text is stitched in order and nothing is lost. The bar says where it dropped.
   */
  function fallBack(id: string, why?: "empty") {
    const live = lives.get(id);
    if (!live) return;
    closeLive(id, "fallback");
    const rec = recordings.get(id);
    if (!rec || rec.state === "cancelled") return;
    // Never the provider's words or the error: they can carry text or the key.
    log(`recording ${id}: ${why === "empty" ? "the cloud engine heard no words" : "the cloud engine stopped"}; the local model takes over`);
    delete rec.via;
    const ordered = [...rec.chunks].sort((a, b) => a.seq - b.seq);
    const lastFinal = why === "empty" ? -Infinity : live.finalTokens.at(-1)?.endMs ?? 0;
    let at = 0, keep = -1, keptMs = 0;
    for (const [index, chunk] of ordered.entries()) {
      if (chunk.seq !== index) break;
      at += chunk.bytes / 32;
      if (at > lastFinal + 1) break;
      keep = index;
      keptMs = at;
    }
    if (keep >= 0) {
      const words = joinText([live.finalTokens.filter((token) => token.endMs <= keptMs + 1).map((token) => token.text).join("")]);
      ordered.slice(0, keep + 1).forEach((chunk, index) => { chunk.state = "done"; chunk.text = index === 0 ? words : ""; chunk.attempts++; delete chunk.error; });
    }
    const label = options.live?.label?.();
    // Short enough for one phone line (NOTE_MAX with a short label like "Soniox"): which part is local, and why.
    setFallback(rec, keep >= 0 ? { provider: label ?? UNNAMED, reason: "dropped", localFromMs: Math.round(keptMs) } : { provider: label ?? UNNAMED, reason: why ?? "no-answer" });
    settle(rec);
    void save(rec).catch((error) => log(`save ${rec.id}: ${error.message}`)).then(() => emit(rec));
    for (const chunk of rec.chunks) if (chunk.state === "pending") enqueue(id, chunk.seq);
  }

  /** Retry through the cloud: every saved part again, in order, from disk. False: the local model's Retry instead. */
  async function retryInCloud(rec: Recording): Promise<boolean> {
    if (!openLive(rec, "retry")) return false;
    const live = lives.get(rec.id)!;
    if (rec.state === "recording" || rec.state === "cancelled") delete rec.cancelledAt;
    rec.total = Math.max(rec.total ?? 0, rec.chunks.length);
    rec.state = "transcribing";
    rec.queuedAt = now();
    delete rec.parkedAt;
    delete rec.insertedAt;
    for (const chunk of rec.chunks) { chunk.state = "pending"; chunk.text = ""; chunk.attempts = 0; delete chunk.error; }
    settle(rec);
    await save(rec);
    emit(rec);
    for (const chunk of rec.chunks) {
      try { live.parts.set(chunk.seq, new Uint8Array(await readFile(join(dirOf(rec.id), chunkFile(chunk.seq))))); } catch { /* a missing part: the stream ends short */ }
    }
    feedParts(rec, live);
    maybeEnd(rec);
    return true;
  }

  const loaded = (async () => {
    await mkdir(base, { recursive: true, mode: 0o700 });
    for (const name of await readdir(base)) {
      if (!ID.test(name)) continue;
      try {
        const rec = JSON.parse(await readFile(join(base, name, "meta.json"), "utf8")) as Recording;
        // A chunk file that made it to disk before a crash, but not into meta.json, still counts.
        const files = (await readdir(join(base, name))).filter((file) => /^\d{4}\.pcm$/.test(file));
        for (const file of files) {
          const seq = Number(file.slice(0, 4));
          if (!rec.chunks.some((chunk) => chunk.seq === seq)) rec.chunks.push({ seq, bytes: 0, state: "pending", text: "", attempts: 0 });
        }
        recordings.set(rec.id, rec);
      } catch (error) {
        log(`skipped recording ${name}: ${(error as Error).message}`);
      }
    }
    for (const rec of [...recordings.values()].sort((a, b) => a.createdAt - b.createdAt)) {
      // A stream doesn't survive a restart: what it hadn't finished goes to the local model.
      if (rec.via === "cloud") {
        delete rec.via;
        if (rec.chunks.some((chunk) => chunk.state === "pending")) setFallback(rec, { provider: options.live?.label?.() ?? UNNAMED, reason: "no-answer" });
      }
      settle(rec);
      if (rec.state === "cancelled") continue;
      for (const chunk of rec.chunks) if (chunk.state === "pending") enqueue(rec.id, chunk.seq);
    }
  })();

  const core: DictationCore = {
    ready: () => loaded,
    async start(input = {}) {
      await loaded;
      const id = input.id ?? randomUUID().replaceAll("-", "").slice(0, 20);
      const dir = dirOf(id);
      const existing = recordings.get(id);
      if (existing) return existing;
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const rec: Recording = { id, createdAt: now(), updatedAt: now(), state: "recording", total: null, chunks: [], text: "", source: input.source ?? "composer", ...(validStamp(input.stampedAt) ? { stampedAt: input.stampedAt } : {}), ...(validAge(input.ageMs) ? { queuedAt: now() - input.ageMs } : {}), ...(input.delivery === "caller" ? { delivery: "caller" as const } : {}) };
      recordings.set(id, rec);
      openLive(rec);
      await save(rec);
      emit(rec);
      return rec;
    },
    async addChunk(id, seq, pcm) {
      await loaded;
      if (!Number.isInteger(seq) || seq < 0 || seq > 9999) throw new Error("That chunk number isn't valid.");
      const rec = require(id);
      if (rec.chunks.some((chunk) => chunk.seq === seq)) return { seq };
      const dir = dirOf(id);
      // Durable before anything else happens to it: write, flush, then rename into place.
      const tmp = join(dir, `${chunkFile(seq)}.tmp`);
      const handle = await open(tmp, "w", 0o600);
      try {
        await handle.writeFile(pcm);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tmp, join(dir, chunkFile(seq)));
      rec.chunks.push({ seq, bytes: pcm.length, state: "pending", text: "", attempts: 0 });
      const live = lives.get(id);
      if (live) { live.parts.set(seq, pcm); feedParts(rec, live); }
      settle(rec);
      await save(rec);
      emit(rec);
      maybeEnd(rec);
      if (rec.state !== "cancelled") enqueue(id, seq);
      return { seq };
    },
    async finish(id, total, where = {}) {
      await loaded;
      const rec = require(id);
      if (rec.state === "cancelled") return rec;
      rec.total = Math.max(total, rec.chunks.length);
      if (where.intent) rec.intent = where.intent;
      if (where.target) rec.target = where.target;
      if (rec.state === "recording") rec.state = "transcribing";
      settle(rec);
      await save(rec);
      emit(rec);
      maybeEnd(rec);
      return rec;
    },
    async cancel(id) {
      await loaded;
      const rec = require(id);
      closeLive(id);
      rec.state = "cancelled";
      rec.cancelledAt = now();
      settle(rec);
      await save(rec);
      emit(rec);
      return rec;
    },
    async retry(id) {
      await loaded;
      const rec = require(id);
      // A stream still going is dropped quietly; Retry then goes through the cloud engine when it's on.
      if (lives.has(id)) { closeLive(id); delete rec.via; }
      if (options.live && rec.chunks.length && await retryInCloud(rec)) return rec;
      // A recording whose app went away mid-way transcribes what was saved.
      if (rec.state === "recording" || rec.state === "cancelled") {
        rec.total = rec.chunks.length;
        delete rec.cancelledAt;
      }
      rec.state = "transcribing";
      rec.queuedAt = now();
      delete rec.parkedAt;
      for (const chunk of rec.chunks) if (chunk.state === "failed") { chunk.state = "pending"; chunk.attempts = 0; }
      settle(rec);
      await save(rec);
      emit(rec);
      for (const chunk of rec.chunks) if (chunk.state === "pending") enqueue(id, chunk.seq);
      return rec;
    },
    async markInserted(id) {
      await loaded;
      const rec = require(id);
      rec.insertedAt ??= now();
      claims.delete(id);
      await save(rec);
      emit(rec);
      return rec;
    },
    async remove(id) {
      await loaded;
      const dir = dirOf(id);
      closeLive(id);
      recordings.delete(id);
      await (writes.get(id) ?? Promise.resolve());
      writes.delete(id);
      await rm(dir, { recursive: true, force: true });
    },
    get: (id) => recordings.get(id),
    list: () => [...recordings.values()].sort((a, b) => b.createdAt - a.createdAt),
    async wav(id) {
      await loaded;
      const rec = require(id);
      const parts: Uint8Array[] = [];
      for (const chunk of [...rec.chunks].sort((a, b) => a.seq - b.seq)) {
        try { parts.push(new Uint8Array(await readFile(join(dirOf(id), chunkFile(chunk.seq))))); } catch { /* a missing chunk is skipped */ }
      }
      const pcm = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
      let at = 0;
      for (const part of parts) { pcm.set(part, at); at += part.length; }
      return pcm16ToWav(pcm);
    },
    subscribe(id, fn) {
      const entry = { id, fn };
      listeners.add(entry);
      return () => { listeners.delete(entry); };
    },
    async sweep() {
      await loaded;
      const gone: string[] = [];
      for (const rec of [...recordings.values()]) {
        const since = rec.insertedAt ?? (rec.state === "cancelled" ? rec.cancelledAt : undefined);
        if (since === undefined || now() - since < retention) continue;
        await core.remove(rec.id);
        gone.push(rec.id);
      }
      return gone;
    },
    queued: () => queue.length,
    queue: () => queueItems(recordings.values(), claims, now()),
    subscribeQueue(fn) {
      queueListeners.add(fn);
      return () => { queueListeners.delete(fn); };
    },
    claim(id, owner) {
      const item = queueItems(recordings.values(), claims, now()).find((entry) => entry.id === id);
      if (!item) return { ok: false, reason: "gone" };
      const held = claims.get(id);
      if (held && held.until > now() && held.owner !== owner) return { ok: false, reason: "claimed" };
      if (item.state !== "ready") return { ok: false, reason: "not-ready" };
      if (!item.deliverable && !(held && held.owner === owner)) return { ok: false, reason: "earlier-first" };
      claims.set(id, { owner, until: now() + leaseMs });
      // When the lease runs out the item is deliverable again: say so to every window.
      const timer = setTimeout(() => { timers.delete(timer); if (claims.get(id)?.owner === owner && claims.get(id)!.until <= now()) { claims.delete(id); emitQueue(); } }, leaseMs + 1);
      timer.unref?.();
      timers.add(timer);
      emitQueue();
      return { ok: true };
    },
    release(owner) {
      let any = false;
      for (const [id, claim] of claims) if (claim.owner === owner) { claims.delete(id); any = true; }
      if (any) emitQueue();
    },
    async fallback(id, reason) {
      await loaded;
      const rec = require(id);
      rec.fallback = reason;
      rec.intent = "edit";
      await save(rec);
      emit(rec);
      return rec;
    },
    async park(id) {
      await loaded;
      const rec = require(id);
      rec.parkedAt ??= now();
      claims.delete(id);
      await save(rec);
      emit(rec);
      return rec;
    },
    async stream(id, at, pcm) {
      await loaded;
      const live = lives.get(id);
      if (!live || !Number.isSafeInteger(at) || at < 0) return;
      require(id);
      feed(live, at * 2, pcm);
    },
    async close() {
      closed = true;
      for (const id of [...lives.keys()]) closeLive(id);
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      await loaded.catch(() => undefined);
      await Promise.all(writes.values());
    },
  };
  return core;
}
