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

export const startRpc = defineRpc({ name: "dictation.start", input: byId, output: recordingSummary });
export const chunkRpc = defineRpc({
  name: "dictation.chunk",
  input: z.object({ id: recordingId, seq: z.number().int().min(0).max(9999), pcm: z.string().max(2_000_000) }),
  output: z.object({ seq: z.number() }),
});
export const finishRpc = defineRpc({ name: "dictation.finish", input: z.object({ id: recordingId, total: z.number().int().min(0) }), output: recordingSummary });
export const cancelRpc = defineRpc({ name: "dictation.cancel", input: byId, output: recordingSummary });
export const retryRpc = defineRpc({ name: "dictation.retry", input: byId, output: recordingSummary });
export const insertedRpc = defineRpc({ name: "dictation.inserted", input: byId, output: recordingSummary });
export const removeRpc = defineRpc({ name: "dictation.remove", input: byId, output: z.object({ ok: z.boolean() }) });
export const listRpc = defineRpc({ name: "dictation.list", input: z.object({}), output: z.object({ recordings: z.array(recordingSummary) }) });
export const wavRpc = defineRpc({ name: "dictation.wav", input: byId, output: z.object({ wav: z.string(), name: z.string() }) });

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
