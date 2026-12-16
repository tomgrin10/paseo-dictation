// Web-only access (the desktop app and browsers): the mic, IndexedDB and file downloads.
// Native clients get no mic here; see capture.ts for how a host recordAudio API plugs in.
import { Platform } from "react-native";
import { joinPrompt } from "./text";
import { ownLine, type LineElement } from "./setup-line";
import { roomForBar } from "./placement";
import { MIC_TAKEN, type StoredChunk } from "./session";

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

export type MirroredChunk = StoredChunk;
const key = (chunk: Pick<MirroredChunk, "host" | "id" | "seq">) => `${chunk.host}/${chunk.id}/${String(chunk.seq).padStart(4, "0")}`;

export const mirror = {
  /** False when this device couldn't keep it (no IndexedDB here, or the write failed): the bar then never says it's saved. */
  async put(chunk: MirroredChunk): Promise<boolean> {
    if (!db()) return false;
    try { await run("readwrite", (store) => store.put(chunk, key(chunk))); return true; } catch { return false; }
  },
  async drop(chunk: Pick<MirroredChunk, "host" | "id" | "seq">) { await run("readwrite", (store) => store.delete(key(chunk))).catch(() => undefined); },
  async pending(host: string): Promise<MirroredChunk[]> {
    const all = await run<MirroredChunk[]>("readonly", (store) => store.getAll()).catch(() => undefined);
    return (all ?? []).filter((chunk) => chunk.host === host);
  },
};

/**
 * Calls `listener` when the page may be about to freeze or go away: hidden (a phone's lock screen, another app) or
 * pagehide (a closed tab, a reload). Phones often don't say more before freezing the page.
 */
export function whenPageHides(listener: () => void): () => void {
  const doc = g.document;
  if (!isWeb || !doc?.addEventListener) return () => undefined;
  const onVisibility = () => { if (doc.visibilityState === "hidden") listener(); };
  doc.addEventListener("visibilitychange", onVisibility);
  g.addEventListener?.("pagehide", listener);
  return () => { doc.removeEventListener("visibilitychange", onVisibility); g.removeEventListener?.("pagehide", listener); };
}

/** Calls `listener` when the browser says the network is back. */
export function whenOnline(listener: () => void): () => void {
  if (!isWeb || !g.addEventListener) return () => undefined;
  g.addEventListener("online", listener);
  return () => g.removeEventListener("online", listener);
}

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
 * The room for the live bar in the composer's pill rail around `node` (Paseo's content-width track: the nearest
 * ancestor with a max-width), less the other pills beside it (a "N waiting" pill) and their gaps, kept current with a
 * ResizeObserver and a MutationObserver (pills come and go). The rail wraps each item in content-sized elements in a
 * scrolling track, so a plugin can't fill it with a percentage, and a bar as wide as the whole rail pushed its own
 * buttons past the edge (12-16). Returns a cleanup; calls nothing off the web.
 */
export function watchRailWidth(node: unknown, onWidth: (width: number) => void): () => void {
  if (!isWeb || !node || !g.ResizeObserver || !g.getComputedStyle) return () => undefined;
  let rail: Any = (node as Any).parentElement;
  while (rail && rail !== g.document.body && g.getComputedStyle(rail).maxWidth === "none") rail = rail.parentElement;
  if (!rail || rail === g.document.body) return () => undefined;
  // The scrolling track holding the pills, and the pill that holds this bar.
  let mine: Any = node;
  let track: Any = mine.parentElement;
  while (track && track !== rail && !/auto|scroll/.test(g.getComputedStyle(track).overflowX)) { mine = track; track = track.parentElement; }
  const pills = (): Any[] => (track && track !== rail ? [...track.children].filter((child: Any) => child !== mine) : []);
  const width = (el: Any): number => {
    const box = el.getBoundingClientRect().width;
    return box || [...el.children].reduce((sum: number, child: Any) => sum + width(child), 0);
  };
  const report = () => {
    const gap = track && track !== rail ? parseFloat(g.getComputedStyle(track).columnGap) || 0 : 0;
    onWidth(roomForBar({ rail: rail.clientWidth, others: pills().map(width).filter((w) => w > 0), gap }));
  };
  const resize = new g.ResizeObserver(report);
  const observe = () => { resize.disconnect(); resize.observe(rail); for (const pill of pills()) resize.observe(pill.firstElementChild ?? pill); };
  observe();
  const mutation = g.MutationObserver && track && track !== rail ? new g.MutationObserver(() => { observe(); report(); }) : null;
  mutation?.observe(track, { childList: true });
  report();
  return () => { resize.disconnect(); mutation?.disconnect(); };
}

/** New workspace: the live bar on a line of its own, last among the setup fields (client/setup-line.ts). */
export function ownSetupLine(node: unknown): () => void {
  if (!isWeb || !node || typeof g.getComputedStyle !== "function") return () => undefined;
  return ownLine(node as LineElement, (element) => g.getComputedStyle(element));
}

/**
 * Puts `value` at the end of the message box next to `node` (a view on the same screen), for a box whose composer the
 * plugin can't reach: on a phone, Paseo folds the New workspace toolbar into a closed sheet and doesn't mount its
 * items. Sets the value the way typing does (the native setter, then an input event), so the screen's state follows.
 * False when there's no such box; the caller then leaves the text in the line.
 */
export function insertNearBox(node: unknown, value: string): boolean {
  if (!isWeb) return false;
  for (let el = node as Any; el && el !== g.document?.body; el = el.parentElement) {
    if (typeof el.querySelector !== "function") continue;
    const box = el.querySelector('[data-testid="message-input-root"] textarea');
    if (!box) continue;
    const setter = Object.getOwnPropertyDescriptor(g.HTMLTextAreaElement.prototype, "value")?.set;
    if (!setter) return false;
    const before: string = box.value ?? "";
    setter.call(box, joinPrompt(before, value));
    box.dispatchEvent(new g.Event("input", { bubbles: true }));
    return true;
  }
  return false;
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

/** The toolbar mic's test id (MicItem), so the bar can tell when Paseo folded it into a sheet. */
export const TOOLBAR_MIC = "dictation-toolbar-mic";

/**
 * Calls `onShown` with whether the message box next to `node` (same pane) shows the toolbar mic. Paseo folds composer
 * items into a sheet when the box is narrow (phones, a narrow panel) and doesn't mount them there, so the bar offers
 * its own one-tap mic exactly then. Rechecked when the box resizes. Off the web it reports false (no toolbar to see).
 */
export function watchToolbarMic(node: unknown, onShown: (shown: boolean) => void): () => void {
  if (!isWeb || !node) { onShown(false); return () => undefined; }
  let box: Any = null;
  for (let el = node as Any; el && el !== g.document?.body; el = el.parentElement) {
    if (typeof el.querySelector !== "function") continue;
    box = el.querySelector('[data-testid="message-input-root"]');
    if (box) break;
  }
  if (!box) { onShown(false); return () => undefined; }
  let last: boolean | null = null;
  const check = () => {
    const mic = box.querySelector(`[data-testid="${TOOLBAR_MIC}"]`);
    const shown = Boolean(mic && mic.offsetParent !== null && mic.getClientRects().length > 0);
    if (shown !== last) { last = shown; onShown(shown); }
  };
  check();
  // Paseo measures and folds after layout: look again once it settled, and whenever the box changes size.
  const later = setTimeout(check, 300);
  const observer = g.ResizeObserver ? new g.ResizeObserver(check) : null;
  observer?.observe(box);
  return () => { clearTimeout(later); observer?.disconnect(); };
}
