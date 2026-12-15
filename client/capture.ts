// Where the mic comes from. Today: the web mic (desktop app and browsers). On a phone, plugins get
// no mic yet. A host `recordAudio(onPcm, signal)` on the plugin's client context (proposed upstream,
// getpaseo/paseo#13375) is feature-detected by that exact name in index.client.tsx; when it's there
// the mic shows on phones too. Nothing depends on it: without it, phones simply have no mic.
import { AppState } from "react-native";
import { openHostMic } from "./host-mic";
import { micErrorText } from "./errors";
import { hasWebMic, openWebMic } from "./web";
import type { Mic } from "./session";

export type { HostRecordAudio } from "./host-mic";
import type { HostRecordAudio } from "./host-mic";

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

export async function openMic(onAudio: (samples: Float32Array, rate: number) => void, onLevel: (level: number) => void, onEnded: (problem: string | null) => void = () => undefined): Promise<Mic> {
  if (hasWebMic()) {
    try {
      return await openWebMic(onAudio, onLevel, onEnded);
    } catch (error) {
      throw new Error(micErrorText(error));
    }
  }
  if (!host) throw new Error("This app doesn't give plugins the microphone yet.");
  return openHostMic(host, AppState, onAudio, onLevel, onEnded);
}
