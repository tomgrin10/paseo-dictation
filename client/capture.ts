// Where the mic comes from. Today: the web mic (desktop app and browsers). On a phone, plugins get
// no mic yet. A host `recordAudio(onPcm, signal)` on the plugin's client context (proposed upstream,
// getpaseo/paseo#13375) is feature-detected by that exact name in index.client.tsx; when it's there
// the mic shows on phones too. Nothing depends on it: without it, phones simply have no mic.
import { hasWebMic, micErrorText, openWebMic } from "./web";
import type { Mic } from "./session";

/** 16 kHz mono PCM16 bytes until `signal` aborts. Rejects with `{ reason: "busy" }` while Paseo's dictation has the mic. */
export type HostRecordAudio = (onPcm: (pcm: Uint8Array | Int16Array) => void, signal: AbortSignal) => Promise<void>;

let host: HostRecordAudio | null = null;

/** Called once from the client entry with whatever the context offers. */
export function detectHostRecorder(context: unknown): void {
  const candidate = context && typeof context === "object" ? (context as Record<string, unknown>).recordAudio : undefined;
  host = typeof candidate === "function" ? (candidate.bind(context) as HostRecordAudio) : null;
}

export function hostRecorder(): HostRecordAudio | null {
  return host;
}

/** Can this client record? Decides whether the mic shows at all. Prefers the web mic where both exist. */
export function canRecord(): boolean {
  return hasWebMic() || host !== null;
}

export function hostErrorText(error: unknown): string {
  if ((error as { reason?: string } | null)?.reason === "busy") return "Paseo's own dictation is using the microphone. Stop it, then try again.";
  return micErrorText(error);
}

function toFloats(pcm: Uint8Array | Int16Array): Float32Array {
  const ints = pcm instanceof Int16Array ? pcm : new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2));
  const floats = new Float32Array(ints.length);
  for (let i = 0; i < ints.length; i++) floats[i] = ints[i] / 32768;
  return floats;
}

export async function openMic(onAudio: (samples: Float32Array, rate: number) => void, onLevel: (level: number) => void): Promise<Mic> {
  if (hasWebMic()) {
    try {
      return await openWebMic(onAudio, onLevel);
    } catch (error) {
      throw new Error(micErrorText(error));
    }
  }
  const record = host;
  if (!record) throw new Error("This app doesn't give plugins the microphone yet.");
  const controller = new AbortController();
  let failed: unknown = null;
  const running = record((pcm) => {
    const samples = toFloats(pcm);
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
    onLevel(Math.min(1, Math.sqrt(sum / Math.max(1, samples.length)) * 6));
    onAudio(samples, 16_000);
  }, controller.signal);
  running.catch((error) => { failed = error; });
  // A busy or refused mic rejects at once; give it a moment to say so.
  await new Promise((resolve) => setTimeout(resolve, 50));
  if (failed) throw new Error(hostErrorText(failed));
  return { stop: () => controller.abort() };
}
