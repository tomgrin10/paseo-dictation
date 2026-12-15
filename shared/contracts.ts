import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const PLUGIN_ID = "dictation";
/**
 * Cmd+Alt+D (Ctrl+Alt+D off a Mac). Paseo's own dictation keeps Cmd/Ctrl+D and a plugin can't take it over;
 * to use Cmd/Ctrl+D here, unbind Paseo's "Start/stop dictation" and rebind this in Settings → Shortcuts.
 */
export const SHORTCUT = "Mod+Alt+D";
/** Recording ids are made by the client, so a chunk can be kept in IndexedDB before the server answers. */
export const recordingId = z.string().regex(/^[A-Za-z0-9_-]{6,64}$/);

export const recordingState = z.enum(["recording", "transcribing", "done", "failed", "cancelled"]);
export type RecordingStateName = z.infer<typeof recordingState>;

export const recordingSummary = z.object({
  id: z.string(),
  createdAt: z.number(),
  state: recordingState,
  text: z.string(),
  seconds: z.number(),
  pending: z.number(),
  error: z.string().optional(),
  insertedAt: z.number().optional(),
  source: z.string(),
  /** When it's deleted on its own; absent while it's kept until you delete it. */
  deletesAt: z.number().optional(),
});
export type RecordingSummary = z.infer<typeof recordingSummary>;

const byId = z.object({ id: recordingId });
/** Send the text when it's ready, or put it in the box to edit (set at stop). */
export const queueIntent = z.enum(["send", "edit"]);
/** targetKey(...) */
export const queueTarget = z.string().min(1).max(200);

/**
 * `stampedAt`: the renderer's Date.now() at start, the same clock for every host's copy (orders their lines as one).
 * `ageMs`: a recording moved here from another copy started this long ago, so it keeps its place in this host's line.
 */
export const startRpc = defineRpc({
  name: "dictation.start",
  input: byId.extend({ stampedAt: z.number().int().positive().optional(), ageMs: z.number().min(0).max(7 * 86_400_000).optional() }),
  output: recordingSummary,
});
export const chunkRpc = defineRpc({
  name: "dictation.chunk",
  input: z.object({ id: recordingId, seq: z.number().int().min(0).max(9999), pcm: z.string().max(2_000_000) }),
  output: z.object({ seq: z.number() }),
});
export const finishRpc = defineRpc({
  name: "dictation.finish",
  input: z.object({ id: recordingId, total: z.number().int().min(0), intent: queueIntent.optional(), target: queueTarget.optional() }),
  output: recordingSummary,
});
export const cancelRpc = defineRpc({ name: "dictation.cancel", input: byId, output: recordingSummary });
export const retryRpc = defineRpc({ name: "dictation.retry", input: byId, output: recordingSummary });
export const insertedRpc = defineRpc({ name: "dictation.inserted", input: byId, output: recordingSummary });
export const removeRpc = defineRpc({ name: "dictation.remove", input: byId, output: z.object({ ok: z.boolean() }) });
export const listRpc = defineRpc({ name: "dictation.list", input: z.object({}), output: z.object({ recordings: z.array(recordingSummary) }) });
export const wavRpc = defineRpc({ name: "dictation.wav", input: byId, output: z.object({ wav: z.string(), name: z.string() }) });

/**
 * The recording queue: stopped recordings waiting to reach their chat or text box, oldest first, per host. Starting a
 * new recording never waits for earlier ones; each is saved first and transcribed in line, one model in memory.
 */
export const queueState = z.enum(["uploading", "waiting", "transcribing", "failed", "ready"]);
export type QueueState = z.infer<typeof queueState>;
export const queueFallback = z.enum(["attachments", "send-failed"]);
export type QueueFallback = z.infer<typeof queueFallback>;
export const queueItem = z.object({
  id: z.string(),
  /** uploading: stopped, parts still reaching the host; waiting: behind another recording; ready: the text is final. */
  state: queueState,
  seconds: z.number(),
  /** Parts the recording has; `pending` of them aren't transcribed yet: progress is (parts - pending) / parts. */
  parts: z.number(),
  pending: z.number(),
  text: z.string(),
  intent: queueIntent.nullable(),
  /** targetKey(...): where the text goes. Null for recordings made before the queue. */
  target: z.string().nullable(),
  /** 1-based place in line. */
  position: z.number(),
  /** Ready, unclaimed, and nothing earlier in line goes to the same target. Deliver only after `claim` says ok. */
  deliverable: z.boolean(),
  fallback: queueFallback.optional(),
  error: z.string().optional(),
  source: z.string(),
  createdAt: z.number(),
  /** The starting client's clock; order several hosts' lines by it (createdAt is each host's own clock). */
  stampedAt: z.number().optional(),
});
export type QueueItem = z.infer<typeof queueItem>;

/** Where a recording's text goes: a chat ("agent:<hostId>:<agentId>") or a text box with no agent yet ("composer:<id>"). */
export type QueueTargetRef = { agent: string; host: string } | { composer: string };
export function targetKey(ref: QueueTargetRef): string {
  return "agent" in ref ? `agent:${ref.host}:${ref.agent}` : `composer:${ref.composer}`;
}

export const queueRpc = defineRpc({ name: "dictation.queue", input: z.object({}), output: z.object({ items: z.array(queueItem) }) });
/** The whole line on every change, host-wide: a reloaded or second window sees items it didn't start. */
export const queueSubscription = defineSubscription({ name: "dictation.queue-watch", input: z.object({}), event: z.object({ items: z.array(queueItem) }) });
/** The one gate for delivering in order; the claim lasts 30 s (claim again to renew), then the item is free again. */
export const claimRpc = defineRpc({
  name: "dictation.claim",
  input: z.object({ id: recordingId, owner: z.string().min(1).max(100) }),
  output: z.object({ ok: z.boolean(), reason: z.enum(["not-ready", "earlier-first", "claimed", "gone"]).optional() }),
});
export const fallbackRpc = defineRpc({ name: "dictation.fallback", input: z.object({ id: recordingId, reason: queueFallback }), output: recordingSummary });
export const parkRpc = defineRpc({ name: "dictation.park", input: byId, output: recordingSummary });

export const engineStatus = z.object({
  state: z.enum(["unloaded", "loading", "ready", "failed"]),
  model: z.string().nullable(),
  language: z.string(),
  pid: z.number().nullable(),
  rssBytes: z.number().nullable(),
  loadMs: z.number().nullable(),
  lastMs: z.number().nullable(),
  problem: z.string().nullable(),
  queued: z.number(),
  /** The recording queue, oldest first. */
  line: z.array(queueItem),
  root: z.string(),
  socket: z.string().nullable(),
});
export type EngineStatusInfo = z.infer<typeof engineStatus>;
export const statusRpc = defineRpc({ name: "dictation.status", input: z.object({}), output: engineStatus });
/** Loads the model when the mic is pressed, so the first chunk doesn't wait for it. */
export const warmRpc = defineRpc({ name: "dictation.warm", input: z.object({}), output: z.object({ ok: z.boolean(), problem: z.string().nullable() }) });

export const dictationEvent = z.object({
  id: z.string(),
  state: recordingState,
  text: z.string(),
  pending: z.number(),
  error: z.string().optional(),
});
export type DictationEventInfo = z.infer<typeof dictationEvent>;
export const watchSubscription = defineSubscription({ name: "dictation.watch", input: byId, event: dictationEvent });

// Transcribing on this device ("This Mac"): see client/devices.ts and AGENTS.md.
/** Which device this copy of the plugin runs on, so the app can tell which host is the computer it runs on. */
export const deviceInfo = z.object({ platform: z.string(), home: z.string(), hostname: z.string(), pid: z.number(), ppid: z.number() });
export type DeviceInfo = z.infer<typeof deviceInfo>;
export const deviceRpc = defineRpc({ name: "dictation.device", input: z.object({}), output: deviceInfo });
/** One recording's state, for callers that can't hold a subscription (the other copy's watch polls it). */
export const getRpc = defineRpc({ name: "dictation.get", input: byId, output: z.object({ recording: recordingSummary.nullable() }) });

/** Where dictation is transcribed: "auto" (this device when it can, else the host), "this-device" or "host". */
export const transcribeOn = z.enum(["auto", "this-device", "host"]);
export type TranscribeOn = z.infer<typeof transcribeOn>;
export const transcribeOnGetRpc = defineRpc({ name: "dictation.transcribe_on.get", input: z.object({}), output: z.object({ transcribeOn }) });
export const transcribeOnSetRpc = defineRpc({ name: "dictation.transcribe_on.set", input: z.object({ transcribeOn }), output: z.object({ transcribeOn }) });
