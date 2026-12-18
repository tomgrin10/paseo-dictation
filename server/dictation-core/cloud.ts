// The cloud engine, provider-neutral (AGENTS.md "The cloud engine"). A provider is an adapter with this shape; the
// core streams a recording's audio to it while it's spoken and shows its partial text live. Any trouble, and the
// recording goes to the local model instead, with `FALLBACK_NOTE` on it. No provider ships yet (Tom picks one).

/** Text so far: `final` won't change, `partial` may. */
export interface CloudText {
  final: string;
  partial: string;
  /** The final words with where each ends in the audio (ms from the start), so a drop can be stitched at a part. */
  finalTokens?: { text: string; endMs: number }[];
  /** From the provider's per-word language tags: mostly right-to-left (Hebrew) or not. */
  dir?: "rtl" | "ltr";
}

export interface KeyCheck {
  ok: boolean;
  message: string;
  refused?: boolean;
}

export interface CloudStreamOptions {
  /** The person's key for this provider. Never logged, never sent anywhere but the provider. */
  key: string;
  /** A language choice id: "auto", one code ("he") or a mix ("he+en"), from the provider's `languages`. */
  language: string;
  /** Audio is 16 kHz mono PCM16 little-endian, in order, with no gaps. */
  sampleRate: 16_000;
  /** Words the person listed in Settings to help recognition (names, jargon). Absent: nothing is sent as context. */
  terms?: string[];
  /** The languages the person speaks (codes, their order): the text stays within them. Absent: any language. */
  languages?: string[];
  onText(text: CloudText): void;
  /** The stream can't go on (dropped, refused, rate limited). The core falls back to the local model. */
  onError(error: Error): void;
}

/** What a stream cost: the provider's own numbers ("provider"), or the stream's time from its start message to close ("metered"; the connect before it is not billed). */
export interface CloudUsage {
  seconds: number;
  source: "provider" | "metered";
  tokens?: { audio?: number; text?: number };
}

export interface CloudStream {
  /** Which provider and model this stream runs on (for the usage line). */
  meta?: { provider: string; model: string };
  /** What the stream used so far; null when it can't say (the core meters it then). Read once, after it closes. */
  usage?(): CloudUsage | null;
  write(pcm: Uint8Array): void;
  /**
   * Resolves once every byte written so far has left for the provider (or the stream closed). An adapter that paces
   * audio (Soniox: real time) holds some back; the core starts the end deadline only after this. Absent: write() sends
   * at once.
   */
  sent?(): Promise<void>;
  /** No more audio: resolves with the whole text once the provider has finished. */
  end(): Promise<string>;
  /** Drops the connection; safe to call more than once. */
  close(): void;
}

export interface CloudProvider {
  id: string;
  /** The provider's name, shown in Settings. */
  label: string;
  /** Language choices it handles, verified (AGENTS.md: a choice exists only where it's checked). */
  languages: string[];
  /** The published price, for estimates (the cost page and the spend cap); Settings can override it. */
  rate?: { usdPerHour: number; source: string };
  open(options: CloudStreamOptions): Promise<CloudStream>;
  /**
   * Nothing about it shows to a person until its key is saved (agents can still save a key from a file). Saving the key
   * is the opt-in: from then on it's the default engine, like any provider (orchestrator 12-16).
   */
  hiddenWithoutKey?: boolean;
  /**
   * A no-audio call to check a key: "Key works." or the provider's own words, never the key. `refused`: the provider
   * said the key is wrong (it isn't saved); a check that couldn't reach the provider saves the key and says so.
   */
  check?(key: string): Promise<KeyCheck>;
}

/**
 * What the core asks when a recording starts: a stream for it, or null to transcribe locally (no key, no provider).
 * `endTimeoutMs`: how long the provider may stay silent once it has the last audio (`CloudStream.sent`) before the local
 * model takes over. Every answer (`onText`) restarts it: slow is never failed.
 */
export interface LiveEngine {
  open(callbacks: Pick<CloudStreamOptions, "onText" | "onError">): Promise<CloudStream> | null;
  endTimeoutMs?: number;
  /** The provider's name, for the bar's fallback words ("Local from 0:42 (Soniox dropped)"). */
  label?: () => string;
  /** When open() says no although a provider is set (the monthly cap): the plain words for the bar. */
  why?: () => CloudFallback | null;
}

/**
 * One line per closed stream (`onUsage`), for the cost page and the spend cap (server/usage.ts). Never text, audio or
 * a key. `costUsd` only when the provider reports a cost; otherwise cost is seconds x the rate, worked out when read.
 */
export interface UsageLine {
  v: 1;
  id: string | null;
  provider: string;
  model: string;
  kind: "dictation" | "retry" | "key-check";
  outcome: "ok" | "fallback" | "error";
  at: string;
  seconds: number;
  source: "provider" | "metered";
  tokens?: { audio?: number; text?: number };
  costUsd?: number;
}

export const END_TIMEOUT_MS = 15_000;
/** The only words the bar shows about the cloud engine, and only when it falls back. */
/** The bar shows a note on one line; on a phone that's about 33 characters, so every note fits in NOTE_MAX. */
export const NOTE_MAX = 33;
export const FALLBACK_NOTE = "Cloud didn't answer; local now";

/**
 * Why a recording (or part of it) went to the local model, as data. The client builds the bar's words from it
 * (`fallbackWords` in client/choices.ts: it knows the local model's name and the host's); `note` stays the server's
 * one-line text for agents and older clients.
 */
export interface CloudFallback {
  provider: string;
  /** empty: it answered with no words for audio, so the local model listens again (never an empty done for speech). */
  reason: "no-answer" | "dropped" | "cap" | "empty";
  /** Dropped: where the local model took over (the cloud's words before it are kept). */
  localFromMs?: number;
}

/** The server's one line for a fallback (NOTE_MAX): what agents read and what older clients show. */
export function fallbackNote(fallback: CloudFallback): string {
  if (fallback.reason === "cap") return "Monthly cap reached; local now";
  if (fallback.reason === "empty") return `${fallback.provider} heard no words; local now`;
  if (fallback.reason === "dropped" && fallback.localFromMs !== undefined) {
    const seconds = Math.floor(fallback.localFromMs / 1000);
    return `Local from ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")} (${fallback.provider} dropped)`;
  }
  return fallback.provider === UNNAMED ? FALLBACK_NOTE : `${fallback.provider} didn't answer; local now`;
}

/** The provider's name when the engine doesn't give one. */
export const UNNAMED = "The cloud engine";
