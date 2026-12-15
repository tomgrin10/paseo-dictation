// Web-only access (the desktop app and browsers): the mic, IndexedDB and file downloads.
// Native clients get no mic here; see capture.ts for how a host recordAudio API plugs in.
import { Platform } from "react-native";
import { MIC_TAKEN } from "./session";

// The plugin's tsconfig has no DOM lib: the few browser APIs used here are typed at the call.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const g = globalThis as Any;

export const isWeb = Platform.OS === "web";

export function hasWebMic(): boolean {
  return isWeb && typeof g.navigator?.mediaDevices?.getUserMedia === "function" && Boolean(g.AudioContext || g.webkitAudioContext);
}

export interface MicHandle {
  rate: number;
  stop(): void;
}

export { micErrorText } from "./errors";

/**
 * Opens the mic and calls `onAudio` with mono float samples at the device rate. `onEnded` fires when the mic ends on
 * its own: the track ends (permission revoked, the device went away, another app took it), or the page comes back
 * (a phone's lock screen, another app) and the audio can't be resumed.
 */
export async function openWebMic(onAudio: (samples: Float32Array, rate: number) => void, onLevel: (level: number) => void, onEnded: (problem: string | null) => void = () => undefined): Promise<MicHandle> {
  const stream = await g.navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  const Context = g.AudioContext || g.webkitAudioContext;
  const context = new Context();
  const source = context.createMediaStreamSource(stream);
  // ScriptProcessor, as Paseo's own dictation does: no worklet module to load from a plugin bundle.
  const processor = context.createScriptProcessor(4096, 1, 1);
  const mute = context.createGain();
  mute.gain.value = 0;
  processor.onaudioprocess = (event: Any) => {
    const input: Float32Array = event.inputBuffer.getChannelData(0);
    const copy = new Float32Array(input);
    let sum = 0;
    for (let i = 0; i < copy.length; i++) sum += copy[i] * copy[i];
    onLevel(Math.min(1, Math.sqrt(sum / copy.length) * 6));
    onAudio(copy, context.sampleRate);
  };
  source.connect(processor);
  processor.connect(mute);
  mute.connect(context.destination);
  if (context.state === "suspended") await context.resume().catch(() => undefined);

  let stopped = false;
  const end = (problem: string | null) => { if (!stopped) onEnded(problem); };
  const tracks: Any[] = stream.getAudioTracks();
  const onTrackEnded = () => end(MIC_TAKEN);
  // Phones suspend (Safari: "interrupted") the audio while the page is hidden and leave it so when it comes back.
  let check: ReturnType<typeof setTimeout> | null = null;
  const revive = () => {
    if (stopped || g.document?.visibilityState === "hidden") return;
    if (context.state !== "running") void context.resume().catch(() => undefined);
    if (check) clearTimeout(check);
    check = setTimeout(() => {
      if (stopped) return;
      if (context.state !== "running" || tracks.every((track) => track.readyState === "ended")) end(MIC_TAKEN);
    }, 1_500);
  };
  for (const track of tracks) track.addEventListener?.("ended", onTrackEnded);
  context.onstatechange = revive;
  g.document?.addEventListener?.("visibilitychange", revive);
  g.addEventListener?.("pageshow", revive);
  return {
    rate: context.sampleRate,
    stop() {
      stopped = true;
      if (check) clearTimeout(check);
      for (const track of tracks) track.removeEventListener?.("ended", onTrackEnded);
      context.onstatechange = null;
      g.document?.removeEventListener?.("visibilitychange", revive);
      g.removeEventListener?.("pageshow", revive);
      processor.onaudioprocess = null;
      try { source.disconnect(); processor.disconnect(); mute.disconnect(); } catch { /* already gone */ }
      for (const track of stream.getTracks()) track.stop();
      void context.close().catch(() => undefined);
    },
  };
}

// IndexedDB mirror: every chunk is kept in the browser until the server says it's on disk.
const DB = "paseo-dictation";
const STORE = "chunks";
let opening: Promise<Any> | null = null;
function db(): Promise<Any> | null {
  if (!isWeb || !g.indexedDB) return null;
  opening ??= new Promise((resolve, reject) => {
    const request = g.indexedDB.open(DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch((error) => { opening = null; throw error; });
  return opening;
}
async function run<T>(mode: "readonly" | "readwrite", op: (store: Any) => Any): Promise<T | undefined> {
  const opened = db();
  if (!opened) return undefined;
  const database = await opened;
  return new Promise((resolve, reject) => {
    const tx = database.transaction(STORE, mode);
    const request = op(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(request?.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export interface MirroredChunk { host: string; id: string; seq: number; pcm: Uint8Array; final: boolean }
const key = (chunk: Pick<MirroredChunk, "host" | "id" | "seq">) => `${chunk.host}/${chunk.id}/${String(chunk.seq).padStart(4, "0")}`;

export const mirror = {
  async put(chunk: MirroredChunk) { await run("readwrite", (store) => store.put(chunk, key(chunk))).catch(() => undefined); },
  async drop(chunk: Pick<MirroredChunk, "host" | "id" | "seq">) { await run("readwrite", (store) => store.delete(key(chunk))).catch(() => undefined); },
  async pending(host: string): Promise<MirroredChunk[]> {
    const all = await run<MirroredChunk[]>("readonly", (store) => store.getAll()).catch(() => undefined);
    return (all ?? []).filter((chunk) => chunk.host === host);
  },
};

/** Can this app save a file for the person? Paseo's phone app can't from a plugin: no Download button there. */
export function canSaveFiles(): boolean {
  return isWeb && Boolean(g.document?.createElement) && typeof g.URL?.createObjectURL === "function";
}

export function downloadFile(bytes: Uint8Array, name: string, type = "audio/wav"): boolean {
  if (!isWeb || !g.document) return false;
  const url = g.URL.createObjectURL(new g.Blob([bytes], { type }));
  const link = g.document.createElement("a");
  link.href = url;
  link.download = name;
  g.document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => g.URL.revokeObjectURL(url), 10_000);
  return true;
}

/**
 * True when the message box next to `node` (a view in the same chat pane) has attachments: Paseo's attachment tray
 * (`composer-attachment-tray`, since 0.21.0) is showing. A plugin's composer only lists its own attachments, so this
 * is the one way to know; Send then leaves the text in the box instead of sending without them.
 */
export function paneHasAttachments(node: unknown): boolean {
  const pane = paneOf(node);
  return Boolean(pane?.querySelector('[data-testid="composer-attachment-tray"]'));
}

/** The nearest ancestor of `node` that holds a message box: its chat pane (or the box itself for a toolbar item). */
function paneOf(node: unknown): Any {
  if (!isWeb) return null;
  for (let el = node as Any; el && el !== g.document?.body; el = el.parentElement) {
    if (typeof el.querySelector !== "function") continue;
    if (el.getAttribute?.("data-testid") === "message-input-root" || el.querySelector('[data-testid="message-input-root"]')) return el;
  }
  return null;
}

/**
 * While recording, Enter in this pane's message box (or with nothing focused) runs `onEnter` instead of reaching the
 * box. Paseo's box handles Enter itself (it would send the typed text on its own), so a plugin keybinding can't take
 * it: this listens in the capture phase, before the box. Returns the remover.
 */
export function captureEnter(node: unknown, onEnter: () => void): () => void {
  if (!isWeb || typeof g.addEventListener !== "function") return () => undefined;
  // On a touch screen Enter in the box is a new line, not send: leave it alone there.
  if (g.matchMedia?.("(pointer: coarse)")?.matches) return () => undefined;
  const listener = (event: Any) => {
    if (event.key !== "Enter" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
    const pane = paneOf(node);
    const active = g.document?.activeElement;
    const idle = !active || active === g.document?.body;
    if (!pane || !(idle || pane.contains(active))) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    onEnter();
  };
  g.addEventListener("keydown", listener, true);
  return () => g.removeEventListener("keydown", listener, true);
}

/**
 * The desktop app's built-in host (`desktop_daemon_status`), or null in a browser or on a phone. Used to tell which
 * connected host is the computer the app runs on (client/devices.ts).
 */
export async function desktopHost(): Promise<{ serverId: string; home: string; hostname: string | null; pid: number | null; platform: string } | null> {
  const invoke = isWeb ? g.paseoDesktop?.invoke : undefined;
  if (typeof invoke !== "function") return null;
  try {
    const status = await invoke.call(g.paseoDesktop, "desktop_daemon_status");
    if (!status || typeof status !== "object" || typeof status.home !== "string" || !status.home) return null;
    return {
      serverId: typeof status.serverId === "string" ? status.serverId : "",
      home: status.home,
      hostname: typeof status.hostname === "string" ? status.hostname : null,
      pid: typeof status.pid === "number" ? status.pid : null,
      platform: desktopPlatform(),
    };
  } catch {
    return null;
  }
}

function desktopPlatform(): string {
  const agent = String(g.navigator?.userAgentData?.platform ?? g.navigator?.platform ?? g.navigator?.userAgent ?? "");
  if (/mac/i.test(agent)) return "darwin";
  if (/win/i.test(agent)) return "win32";
  return "linux";
}
