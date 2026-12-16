// The live meter's maths, without React Native: what the bar draws comes from the mic's real levels only.

/** Levels kept for the meter: about 4 s of history at the web mic's ~12 readings a second. */
export const HISTORY = 48;

export function pushLevel(levels: readonly number[], level: number, max = HISTORY): number[] {
  const next = levels.length >= max ? levels.slice(levels.length - max + 1) : levels.slice();
  next.push(level);
  return next;
}

/** A mic level (0–1, RMS × 6) as a bar height (0–1): room noise stays flat, speech reads clearly. */
export function shape(level: number): number {
  const gated = Math.max(0, Math.min(1, level) - 0.02) / 0.98;
  return Math.min(1, Math.sqrt(gated) * 1.15);
}

/** `count` bar heights in px, newest on the right; missing history draws as silence (`min`). */
export function barHeights(levels: readonly number[], count: number, min: number, max: number): number[] {
  const recent = levels.slice(-count);
  const pad = count - recent.length;
  return Array.from({ length: count }, (_, i) => i < pad ? min : Math.round(min + (max - min) * shape(recent[i - pad])));
}

/** How much of the recording is transcribed: parts done over parts sent. Never a guess. */
export function doneFraction(parts: number, pending: number): number {
  if (parts <= 0) return 0;
  return Math.max(0, Math.min(1, (parts - pending) / parts));
}

/** A recording in the host's line (the queue's own shape, from feat/recording-queue). */
export interface QueuedItem {
  id: string;
  state: "uploading" | "waiting" | "transcribing" | "failed" | "ready";
  parts: number;
  pending: number;
  text: string;
  intent: "send" | "edit" | null;
  deliverable: boolean;
  /** Only when the cloud engine fell back to the local model. */
  note?: string;
}

/** The few words a queued line says about itself. */
export function queuedWords(item: QueuedItem): string {
  if (item.state === "failed") return "Couldn't transcribe";
  if (item.state === "ready" && !item.deliverable) return item.intent === "send" ? "Sends after the one before" : "Goes in after the one before";
  if (item.text) return item.text;
  if (item.note) return item.note;
  return item.state === "transcribing" ? "Transcribing" : "Waiting";
}
