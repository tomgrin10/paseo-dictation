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

/** Why a recording (or its rest) went to the local model: the provider, the reason, and where it took over. */
export const cloudFallback = z.object({ provider: z.string(), reason: z.enum(["no-answer", "dropped", "cap", "empty"]), localFromMs: z.number().optional() });
export type CloudFallbackInfo = z.infer<typeof cloudFallback>;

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
  /** Streaming to the cloud engine: the client sends live audio (`dictation.stream`) for live text. */
  via: z.literal("cloud").optional(),
  /** Plain words for the bar, only when the cloud engine fell back to the local model. */
  note: z.string().optional(),
  /** The same as data, for the bar's words (fallbackWords in client/choices.ts). */
  cloudFallback: cloudFallback.optional(),
  /** From the cloud's language tags: the text reads right to left. */
  dir: z.enum(["rtl", "ltr"]).optional(),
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
  /** Only when the cloud engine fell back to the local model. */
  note: z.string().optional(),
  /** The same as data, for the bar's words (fallbackWords in client/choices.ts). */
  cloudFallback: cloudFallback.optional(),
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
  /** The language choice in effect ("auto", "he", ...), and plain words when the chosen one isn't the model's. */
  languageChoice: z.string().nullable().optional(),
  mismatch: z.string().nullable().optional(),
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
  /** The cloud engine in use (its provider's name), or null when the local model does everything. */
  cloud: z.string().nullable().optional(),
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
  note: z.string().optional(),
  /** The same as data, for the bar's words (fallbackWords in client/choices.ts). */
  cloudFallback: cloudFallback.optional(),
  dir: z.enum(["rtl", "ltr"]).optional(),
});
export type DictationEventInfo = z.infer<typeof dictationEvent>;
export const watchSubscription = defineSubscription({ name: "dictation.watch", input: byId, event: dictationEvent });

// Models, languages and what the buttons do: this plugin's own settings on this host (settings.json), which override
// Paseo's dictation setting. See server/dictation-core/catalog.ts and AGENTS.md.
export const downloadProgress = z.object({
  state: z.enum(["downloading", "verifying", "unpacking", "done", "failed"]),
  received: z.number(),
  total: z.number(),
  error: z.string().optional(),
});
/** A model's language choice; `needs` names a second model it runs with (Hebrew + English), `recommended` is benchmark-backed. */
export const languageChoiceInfo = z.object({ id: z.string(), label: z.string(), needs: z.string().optional(), recommended: z.boolean().optional() });
export const modelCredit = z.object({ name: z.string(), license: z.string(), url: z.string() });
export const modelInfo = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string(),
  /** Download size in bytes. */
  bytes: z.number(),
  /** ISO 639-1 codes it transcribes. */
  handles: z.array(z.string()),
  /** The language choices that work for it, in menu order. */
  choices: z.array(languageChoiceInfo),
  /** Whether it understands the language choice in effect. */
  handlesChoice: z.boolean(),
  /** Where its files are: Paseo's own download, this plugin's, or not downloaded. */
  files: z.enum(["paseo", "plugin", "none"]),
  download: downloadProgress.optional(),
  credit: modelCredit.optional(),
});
export type ModelInfo = z.infer<typeof modelInfo>;
/** Which of Send and the pencil is the main button, and what Enter does while recording. */
export const barAction = z.enum(["send", "edit"]);
export type BarAction = z.infer<typeof barAction>;
export const dictationSettings = z.object({
  /** This plugin's own choices; null follows Paseo's dictation setting. */
  model: z.string().nullable(),
  language: z.string().nullable(),
  /**
   * The one languages list (codes, the person's order): empty = Detect any language, one = that language, more =
   * detect within them; null = Paseo's language setting. `language` above is derived from it for older clients.
   */
  languages: z.array(z.string()).nullable(),
  /** The last list of two or more, which the bar's menu keeps as its first row after a single pick; null: none yet. */
  recentLanguages: z.array(z.string()).nullable().optional(),
  mainAction: barAction,
  enterKey: barAction,
  /** Settings shows the models under "More models" (a view choice, saved like the others). */
  moreModels: z.boolean(),
  /** What runs: the model and language choice in effect, and where the choice came from. */
  effective: z.object({
    model: z.string().nullable(),
    label: z.string().nullable(),
    language: z.string().nullable(),
    languageLabel: z.string().nullable(),
    from: z.enum(["plugin", "paseo", "fallback"]),
    mismatch: z.string().optional(),
    problem: z.string().optional(),
    /** The language choice's second model, when it isn't downloaded yet: the main model runs alone until it is. */
    needs: z.object({ id: z.string(), label: z.string(), bytes: z.number() }).optional(),
    /** The second model in use beside the main one. */
    helper: z.string().optional(),
    /**
     * The engine and language the next recording runs on: the cloud provider when it's the one (a key saved, not at
     * the cap), else the local model above. The same decision the recording takes, so the bar names what transcribes
     * and a recording's `via` always agrees with it (AGENTS.md "The bar names the engine that transcribes").
     */
    now: z.object({ via: z.enum(["cloud", "local"]), label: z.string().nullable(), language: z.string().nullable(), languageLabel: z.string().nullable() }).optional(),
  }),
  models: z.array(modelInfo),
  /**
   * The cloud engine (opt-in): the providers this plugin has, the chosen one, and whether its key is saved. Never the
   * key. Absent when no provider is registered: then nothing about a cloud shows anywhere (AGENTS.md).
   */
  cloud: z.object({
    providers: z.array(z.object({ id: z.string(), label: z.string(), languages: z.array(z.string()) })).min(1),
    provider: z.string().nullable(),
    hasKey: z.boolean(),
    /** The last key check's answer ("Key works." or the provider's words), until the key changes. */
    check: z.object({ ok: z.boolean(), message: z.string() }).optional(),
    /** The person's words for the cloud engine's context; nothing else is sent. */
    terms: z.array(z.string()),
    /** The monthly spend cap and this month's spend; null: no cap (the default). */
    cap: z.object({ usd: z.number(), spentUsd: z.number() }).nullable(),
    /** The person's or agent's explicit pick; null: the default. */
    engine: z.enum(["cloud", "local"]).nullable(),
    /** The chosen provider has a key, so it runs unless the local engine is picked (a saved key is the opt-in). */
    isDefault: z.boolean(),
    /** Dictation goes to the cloud engine now. */
    active: z.boolean(),
  }).optional(),
});
export type DictationSettings = z.infer<typeof dictationSettings>;
/**
 * A window's one watch on a host (client/feed.ts): the whole line on every change, host-wide, so a reloaded or second
 * window sees items it didn't start. `settings` comes with the first event and whenever they changed.
 */
export const queueSubscription = defineSubscription({ name: "dictation.queue-watch", input: z.object({}), event: z.object({ items: z.array(queueItem), settings: dictationSettings.optional() }) });
export const settingsGetRpc = defineRpc({ name: "dictation.settings.get", input: z.object({}), output: dictationSettings });
/** Each key given changes; null clears a choice (back to Paseo's setting). */
export const settingsSetRpc = defineRpc({
  name: "dictation.settings.set",
  input: z.object({ model: z.string().max(100).nullable().optional(), language: z.string().max(40).nullable().optional(), mainAction: barAction.optional(), enterKey: barAction.optional(), moreModels: z.boolean().optional(),
    languages: z.array(z.string().max(40)).max(20).nullable().optional(),
    cloudTerms: z.array(z.string().max(100)).max(200).nullable().optional(),
    cloudCapUsd: z.number().min(0).max(100_000).nullable().optional(),
    engine: z.enum(["cloud", "local"]).nullable().optional() }),
  output: dictationSettings,
});
/** Saves a cloud provider's key (it becomes the default engine) or, with null, deletes it. The key only goes in. */
export const cloudKeyRpc = defineRpc({
  name: "dictation.cloud.key",
  input: z.object({ provider: z.string().max(40), key: z.string().max(4096).nullable() }),
  output: dictationSettings,
});
/** Live audio for a recording streaming to the cloud engine: `at` is its first sample's offset. Not saved (parts are). */
export const streamRpc = defineRpc({
  name: "dictation.stream",
  input: z.object({ id: recordingId, at: z.number().int().min(0), pcm: z.string().max(400_000) }),
  output: z.object({ ok: z.boolean() }),
});
export const modelDownloadRpc = defineRpc({ name: "dictation.model.download", input: z.object({ id: z.string().max(100) }), output: dictationSettings });
export const modelDeleteRpc = defineRpc({ name: "dictation.model.delete", input: z.object({ id: z.string().max(100) }), output: dictationSettings });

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

// Cloud usage: what the cloud engine cost over time (server/usage.ts, AGENTS.md "Cloud usage"). `usage` is null, and
// the page shows nothing, while no cloud key is saved.
export const usagePeriod = z.enum(["day", "week", "month"]);
export const usageView = z.object({
  provider: z.string(),
  period: usagePeriod,
  /** Oldest first; the last one is the current period (UTC: midnight, Monday, the 1st). */
  buckets: z.array(z.object({ start: z.string(), seconds: z.number(), usd: z.number() })),
  total: z.object({ seconds: z.number(), usd: z.number() }),
  monthUsd: z.number(),
  /** The price per hour the dollars come from; null when none is known yet. */
  rate: z.object({ usdPerHour: z.number(), source: z.enum(["published", "user"]), from: z.string().optional() }).nullable(),
  /** Seconds x rate (true), or every line's cost came from the provider (false). */
  estimate: z.boolean(),
  /** Only while the monthly cap is on. */
  cap: z.object({ usd: z.number(), spentUsd: z.number() }).optional(),
});
export type UsageInfo = z.infer<typeof usageView>;
export const usageGetRpc = defineRpc({ name: "dictation.usage.get", input: z.object({}), output: z.object({ usage: usageView.nullable() }) });
export const usageSetRpc = defineRpc({
  name: "dictation.usage.set",
  input: z.object({ period: usagePeriod.optional(), usdPerHour: z.number().min(0).max(1000).nullable().optional() }),
  output: z.object({ usage: usageView.nullable() }),
});
