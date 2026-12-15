// The dictation core: saved recordings, a FIFO transcription queue and the retention rules.
// Imports only node: modules and its own files, never Paseo, so it can move to the plugin kit as is.
import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isSilent, pcm16ToWav } from "../../shared/audio.ts";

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
}

export interface DictationEvent {
  id: string;
  state: RecordingState;
  text: string;
  error?: string;
  /** Chunks still waiting for the engine. */
  pending: number;
}

export interface Engine {
  transcribe(pcm: Uint8Array): Promise<string>;
}

export interface DictationCoreOptions {
  /** Holds recordings/<id>/{meta.json,NNNN.pcm}. */
  root: string;
  engine: Engine;
  now?: () => number;
  /** Wait before retry number `attempt` (1-based). */
  backoffMs?: (attempt: number) => number;
  /** Engine attempts per chunk before the recording shows as failed (Retry starts over). */
  maxAttempts?: number;
  /** How long inserted or cancelled audio is kept. */
  retentionMs?: number;
  log?: (message: string) => void;
}

export const RETENTION_MS = 24 * 3_600_000;
const ID = /^[A-Za-z0-9_-]{6,64}$/;
const chunkFile = (seq: number) => `${String(seq).padStart(4, "0")}.pcm`;

export function defaultBackoffMs(attempt: number): number {
  return Math.min(60_000, 1000 * 2 ** (attempt - 1));
}

export function joinText(parts: string[]): string {
  return parts.map((part) => part.trim()).filter(Boolean).join(" ");
}

export interface DictationCore {
  ready(): Promise<void>;
  start(input?: { id?: string; source?: string }): Promise<Recording>;
  addChunk(id: string, seq: number, pcm: Uint8Array): Promise<{ seq: number }>;
  finish(id: string, total: number): Promise<Recording>;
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
  let working = false;
  let closed = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const writes = new Map<string, Promise<void>>();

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
    };
    for (const listener of listeners) if (listener.id === null || listener.id === rec.id) {
      try { listener.fn(event); } catch (error) { log(`listener: ${(error as Error).message}`); }
    }
  }

  function settle(rec: Recording) {
    const ordered = [...rec.chunks].sort((a, b) => a.seq - b.seq);
    rec.chunks = ordered;
    rec.text = joinText(ordered.filter((chunk) => chunk.state === "done").map((chunk) => chunk.text));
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
        const job = queue.shift()!;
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

  function enqueue(id: string, seq: number) {
    if (!queue.some((job) => job.id === id && job.seq === seq)) queue.push({ id, seq });
    void pump();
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
      const rec: Recording = { id, createdAt: now(), updatedAt: now(), state: "recording", total: null, chunks: [], text: "", source: input.source ?? "composer" };
      recordings.set(id, rec);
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
      settle(rec);
      await save(rec);
      emit(rec);
      if (rec.state !== "cancelled") enqueue(id, seq);
      return { seq };
    },
    async finish(id, total) {
      await loaded;
      const rec = require(id);
      if (rec.state === "cancelled") return rec;
      rec.total = Math.max(total, rec.chunks.length);
      if (rec.state === "recording") rec.state = "transcribing";
      settle(rec);
      await save(rec);
      emit(rec);
      return rec;
    },
    async cancel(id) {
      await loaded;
      const rec = require(id);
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
      // A recording whose app went away mid-way transcribes what was saved.
      if (rec.state === "recording" || rec.state === "cancelled") {
        rec.total = rec.chunks.length;
        delete rec.cancelledAt;
      }
      rec.state = "transcribing";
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
      await save(rec);
      emit(rec);
      return rec;
    },
    async remove(id) {
      await loaded;
      const dir = dirOf(id);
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
    async close() {
      closed = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      await loaded.catch(() => undefined);
      await Promise.all(writes.values());
    },
  };
  return core;
}
