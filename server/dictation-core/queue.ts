// The line of recordings waiting to reach their text box or chat: one rule for its order and for who may deliver
// next. Pure, so it's tested without disks or engines. Imports only its own files (moves to the plugin kit as is).
import type { Recording } from "./index.ts";
import type { CloudFallback } from "./cloud.ts";

export type QueueState = "uploading" | "waiting" | "transcribing" | "failed" | "ready";
export type QueueIntent = "send" | "edit";
export type QueueFallback = "attachments" | "send-failed";

export interface QueueItem {
  id: string;
  /** uploading: stopped, parts still reaching the host; waiting: behind another recording; ready: text is final. */
  state: QueueState;
  seconds: number;
  /** Parts the recording has (all sent once it's stopped). */
  parts: number;
  /** Parts not transcribed yet: progress is (parts - pending) / parts. */
  pending: number;
  text: string;
  intent: QueueIntent | null;
  /** Where the text goes ("agent:<host>:<agent>", "composer:<id>"; targetKey in shared/contracts.ts); null for older ones. */
  target: string | null;
  /** 1-based place in line, oldest first. */
  position: number;
  /** Ready, not claimed by a live lease, and nothing earlier in line goes to the same target. */
  deliverable: boolean;
  fallback?: QueueFallback;
  error?: string;
  /** Only when the cloud engine fell back to the local model (Recording.note). */
  note?: string;
  cloudFallback?: CloudFallback;
  source: string;
  createdAt: number;
  /** The starting client's clock (Recording.stampedAt), for ordering several hosts' lines as one. */
  stampedAt?: number;
}

export interface Claim { owner: string; until: number }

/** Seconds of 16 kHz PCM16. */
export const secondsOf = (rec: Recording) => Math.round(rec.chunks.reduce((n, chunk) => n + chunk.bytes, 0) / 32_000);

/** In line: stopped (or retried), not delivered, not parked, not cancelled. The live recording isn't in it. */
export function inLine(rec: Recording): boolean {
  return rec.delivery !== "caller" && rec.state !== "recording" && rec.state !== "cancelled" && rec.insertedAt === undefined && rec.parkedAt === undefined;
}

/** When a recording joined the line: its start, or its last Retry. Transcription and delivery both follow it. */
export const lineOrder = (rec: Recording) => rec.queuedAt ?? rec.createdAt;

export function queueItems(recordings: Iterable<Recording>, claims: ReadonlyMap<string, Claim>, now: number): QueueItem[] {
  const line = [...recordings].filter(inLine).sort((a, b) => lineOrder(a) - lineOrder(b) || a.createdAt - b.createdAt);
  const items: QueueItem[] = [];
  let busyAhead = false;
  const blocked = new Set<string>();
  for (const [index, rec] of line.entries()) {
    const done = rec.chunks.filter((chunk) => chunk.state === "done").length;
    const parts = Math.max(rec.total ?? 0, rec.chunks.length);
    const uploading = rec.state === "transcribing" && rec.total !== null && rec.chunks.length < rec.total;
    const working = rec.state === "transcribing";
    const state: QueueState = rec.state === "failed" ? "failed" : rec.state === "done" ? "ready"
      : uploading ? "uploading" : busyAhead ? "waiting" : "transcribing";
    if (working) busyAhead = true;
    const claim = claims.get(rec.id);
    const claimed = claim !== undefined && claim.until > now;
    const free = rec.target === undefined || !blocked.has(rec.target);
    items.push({
      id: rec.id,
      state,
      seconds: secondsOf(rec),
      parts,
      pending: parts - done,
      text: rec.text,
      intent: rec.intent ?? null,
      target: rec.target ?? null,
      position: index + 1,
      deliverable: state === "ready" && !claimed && free,
      ...(rec.fallback ? { fallback: rec.fallback } : {}),
      ...(rec.error ? { error: rec.error } : {}),
      ...(rec.note ? { note: rec.note } : {}),
      ...(rec.cloudFallback ? { cloudFallback: rec.cloudFallback } : {}),
      source: rec.source,
      createdAt: rec.createdAt,
      ...(rec.stampedAt !== undefined ? { stampedAt: rec.stampedAt } : {}),
    });
    if (rec.target !== undefined) blocked.add(rec.target);
  }
  return items;
}
