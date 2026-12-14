// Where the mic comes from. Today: the web mic (desktop app and browsers). On a phone, plugins get
// no mic yet; when Paseo's app adds a `recordAudio` for plugins, `hostRecorder()` picks it up and
// the mic shows there too, with no other change.
import * as PluginClient from "@getpaseo/plugin/client";
import { hasWebMic, micErrorText, openWebMic } from "./web";
import type { Mic } from "./session";

/**
 * The host API this expects (proposed upstream): PCM16 mono chunks at `rate`, until `signal` aborts.
 * `recordAudio({ onAudio(pcm16: Uint8Array, rate: number): void, signal: AbortSignal }): Promise<void>`
 */
type HostRecordAudio = (options: { onAudio(pcm16: Uint8Array, rate: number): void; onLevel?(level: number): void; signal: AbortSignal }) => Promise<void>;

export function hostRecorder(): HostRecordAudio | null {
  const candidate = (PluginClient as unknown as Record<string, unknown>).recordAudio;
  return typeof candidate === "function" ? (candidate as HostRecordAudio) : null;
}

/** Can this client record? Decides whether the mic shows at all. */
export function canRecord(): boolean {
  return hostRecorder() !== null || hasWebMic();
}

export async function openMic(onAudio: (samples: Float32Array, rate: number) => void, onLevel: (level: number) => void): Promise<Mic> {
  const host = hostRecorder();
  if (host) {
    const controller = new AbortController();
    let failed: unknown = null;
    void host({
      signal: controller.signal,
      onLevel,
      onAudio(pcm16, rate) {
        const ints = new Int16Array(pcm16.buffer, pcm16.byteOffset, Math.floor(pcm16.byteLength / 2));
        const floats = new Float32Array(ints.length);
        for (let i = 0; i < ints.length; i++) floats[i] = ints[i] / 32768;
        onAudio(floats, rate);
      },
    }).catch((error) => { failed = error; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (failed) throw new Error(micErrorText(failed));
    return { stop: () => controller.abort() };
  }
  try {
    return await openWebMic(onAudio, onLevel);
  } catch (error) {
    throw new Error(micErrorText(error));
  }
}
