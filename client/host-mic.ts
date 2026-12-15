// The host's mic: Paseo's own recordAudio on the plugin's client context (proposed upstream, getpaseo/paseo#13375),
// used where there's no web mic (Paseo's phone app). No React Native or DOM imports, so node tests cover it.
import { micErrorText } from "./errors.ts";
import { MIC_TAKEN, type Mic } from "./session.ts";

/** 16 kHz mono PCM16 bytes until `signal` aborts. Rejects with `{ reason }`: busy, permissionDenied, noMicrophone, unsupported, startFailed, interrupted, stopped. */
export type HostRecordAudio = (onPcm: (pcm: Uint8Array | Int16Array) => void, signal: AbortSignal) => Promise<void>;
export interface AppStateLike { addEventListener(type: "change", listener: (state: string) => void): { remove(): void } }

/** Plain words for the host's rejections, by `reason` (never the native message). Null: a quiet end (Paseo stopped it). */
export function hostErrorText(error: unknown): string | null {
  switch ((error as { reason?: string } | null)?.reason) {
    case "busy": return "Paseo's own dictation is using the microphone. Stop it, then try again.";
    case "permissionDenied": return "Paseo isn't allowed to use the microphone. Allow it in Settings, then try again.";
    case "noMicrophone": return "No microphone was found.";
    case "unsupported": case "startFailed": return "The microphone didn't start. Another app may be using it.";
    case "interrupted": return MIC_TAKEN;
    case "stopped": return null;
    default: return micErrorText(error);
  }
}

/** Said when the app went to the background mid-recording (phones stop the mic there). */
export const MIC_BACKGROUND = "The recording stopped when Paseo went to the background. What you said is kept.";

function toFloats(pcm: Uint8Array | Int16Array): Float32Array {
  const ints = pcm instanceof Int16Array ? pcm : new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2));
  const floats = new Float32Array(ints.length);
  for (let i = 0; i < ints.length; i++) floats[i] = ints[i] / 32768;
  return floats;
}

/** The host's mic (Paseo's app on a phone). `appState` is React Native's AppState, passed in so tests run in node. */
export async function openHostMic(record: HostRecordAudio, appState: AppStateLike | null, onAudio: (samples: Float32Array, rate: number) => void, onLevel: (level: number) => void, onEnded: (problem: string | null) => void): Promise<Mic> {
  const controller = new AbortController();
  let stopped = false;
  let failed: unknown = null;
  let opened = false;
  const end = (problem: string | null) => {
    if (stopped) return;
    stopped = true;
    controller.abort();
    background?.remove();
    onEnded(problem);
  };
  const running = record((pcm) => {
    const samples = toFloats(pcm);
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
    onLevel(Math.min(1, Math.sqrt(sum / Math.max(1, samples.length)) * 6));
    onAudio(samples, 16_000);
  }, controller.signal);
  // A rejection any time later (a call, Siri, Paseo's dictation, the permission dialog's No) ends the recording;
  // resolving without our abort is a quiet end. Neither is ever dropped.
  running.then(() => end(null), (error) => { if (!opened) failed = error; else end(hostErrorText(error)); });
  // Phones stop the mic in the background: end cleanly there instead of a silent gap.
  const background = appState?.addEventListener?.("change", (state: string) => { if (state === "background") end(MIC_BACKGROUND); });
  // A busy or refused mic rejects at once; give it a moment to say so.
  await new Promise((resolve) => setTimeout(resolve, 50));
  if (failed) {
    stopped = true;
    controller.abort();
    background?.remove();
    throw new Error(hostErrorText(failed) ?? "The microphone stopped.");
  }
  opened = true;
  return { stop: () => { stopped = true; controller.abort(); background?.remove(); } };
}
