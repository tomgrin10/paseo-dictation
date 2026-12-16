// The cloud engine, provider-neutral (AGENTS.md "The cloud engine"). A provider is an adapter with this shape; the
// core streams a recording's audio to it while it's spoken and shows its partial text live. Any trouble, and the
// recording goes to the local model instead, with `FALLBACK_NOTE` on it. No provider ships yet (Tom picks one).

/** Text so far: `final` won't change, `partial` may. */
export interface CloudText {
  final: string;
  partial: string;
}

export interface CloudStreamOptions {
  /** The person's key for this provider. Never logged, never sent anywhere but the provider. */
  key: string;
  /** A language choice id: "auto", one code ("he") or a mix ("he+en"), from the provider's `languages`. */
  language: string;
  /** Audio is 16 kHz mono PCM16 little-endian, in order, with no gaps. */
  sampleRate: 16_000;
  onText(text: CloudText): void;
  /** The stream can't go on (dropped, refused, rate limited). The core falls back to the local model. */
  onError(error: Error): void;
}

export interface CloudStream {
  write(pcm: Uint8Array): void;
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
  open(options: CloudStreamOptions): Promise<CloudStream>;
}

/**
 * What the core asks when a recording starts: a stream for it, or null to transcribe locally (no key, no provider).
 * `endTimeoutMs`: how long the core waits for the final text after the last audio before the local model takes over.
 */
export interface LiveEngine {
  open(callbacks: Pick<CloudStreamOptions, "onText" | "onError">): Promise<CloudStream> | null;
  endTimeoutMs?: number;
}

export const END_TIMEOUT_MS = 15_000;
/** The only words the bar shows about the cloud engine, and only when it falls back. */
/** The bar shows a note on one line; on a phone that's about 33 characters, so every note fits in NOTE_MAX. */
export const NOTE_MAX = 33;
export const FALLBACK_NOTE = "Cloud didn't answer; local now";
