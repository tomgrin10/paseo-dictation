// Transcribing on this device ("This Mac"), without a port or any network code.
//
// Paseo evaluates each connected host's copy of this plugin in the same renderer realm, and each copy's `rpc` is
// bound to its own host (Paseo app/src/plugins/registry.ts, evaluate.ts). The desktop app also runs a built-in host
// on the computer itself. So when Dictation is installed there too, its copy registers here, and the copy serving
// the message box finds it and sends audio to it with Paseo's own link.
//
// This relies on one shared realm. If Paseo ever isolates plugin realms, the registry stays empty and every
// dictation runs on the workspace's host; tests/devices.test.ts keeps that fallback honest. The lookup lives in
// `findThisDevice` alone so it can move to a host-level API (plugin `hosts()` + `rpc({ host })`) later.
import type { DeviceInfo, QueueFallback, QueueItem, RecordingSummary, TranscribeOn } from "../shared/contracts.ts";
import type { SessionApi } from "./session.ts";

/**
 * The handshake. Bump it on any change to `DeviceEngine` or `RegisteredCopy`: copies with a different number never
 * see each other, and dictation runs on the workspace's host.
 */
export const RENDEZVOUS_VERSION = 3;
const KEY = Symbol.for("paseo-dictation.rendezvous");
/** The container's own shape. It never changes: new fields go on the entries, behind RENDEZVOUS_VERSION. */
const SHAPE = 1;

/** Everything the message box needs from another copy's host, through that copy's own `rpc`. */
export interface DeviceEngine extends SessionApi {
  get(input: { id: string }): Promise<{ recording: RecordingSummary | null }>;
  list(input: Record<string, never>): Promise<{ recordings: RecordingSummary[] }>;
  remove(input: { id: string }): Promise<{ ok: boolean }>;
  wav(input: { id: string }): Promise<{ wav: string; name: string }>;
  status(input: Record<string, never>): Promise<{ state: string; model: string | null; problem: string | null }>;
  // Version 2: the copy's line of stopped recordings, for one merged line in the bar (client/across.ts).
  queue(input: Record<string, never>): Promise<{ items: QueueItem[] }>;
  claim(input: { id: string; owner: string }): Promise<{ ok: boolean; reason?: "not-ready" | "earlier-first" | "claimed" | "gone" }>;
  fallback(input: { id: string; reason: QueueFallback }): Promise<RecordingSummary>;
  park(input: { id: string }): Promise<RecordingSummary>;
  /**
   * The line on every change; `null` when the copy stopped answering. Through the copy's own subscription when its
   * Paseo has one, else read every second while the line has items or a recording started here is still going.
   */
  watchQueue(listener: (items: QueueItem[] | null) => void): () => void;
}

export interface RegisteredCopy {
  version: number;
  /** What this copy's host says about itself (`dictation.device`). */
  device: DeviceInfo;
  engine: DeviceEngine;
}

/** The desktop app's built-in host, from `desktop_daemon_status` (client/web.ts). */
export interface DesktopHost {
  serverId: string;
  home: string;
  hostname: string | null;
  pid: number | null;
  platform: string;
}

interface Registry {
  shape: number;
  copies: Set<RegisteredCopy>;
  listeners: Set<() => void>;
}

type Scope = Record<symbol, unknown>;

function registry(scope: Scope): Registry | null {
  const existing = scope[KEY] as Registry | undefined;
  if (existing) return existing.shape === SHAPE && existing.copies instanceof Set ? existing : null;
  const created: Registry = { shape: SHAPE, copies: new Set(), listeners: new Set() };
  scope[KEY] = created;
  return created;
}

function changed(found: Registry) {
  for (const listener of [...found.listeners]) {
    try { listener(); } catch { /* one listener never stops the others */ }
  }
}

/** Adds this copy; the returned function removes it (the plugin's cleanup calls it). */
export function registerCopy(copy: Omit<RegisteredCopy, "version">, scope: Scope = globalThis as unknown as Scope): () => void {
  const found = registry(scope);
  if (!found) return () => undefined;
  const entry: RegisteredCopy = { ...copy, version: RENDEZVOUS_VERSION };
  found.copies.add(entry);
  changed(found);
  return () => {
    if (found.copies.delete(entry)) changed(found);
  };
}

export function onCopiesChange(listener: () => void, scope: Scope = globalThis as unknown as Scope): () => void {
  const found = registry(scope);
  if (!found) return () => undefined;
  found.listeners.add(listener);
  return () => { found.listeners.delete(listener); };
}

export function isRegistered(copy: RegisteredCopy, scope: Scope = globalThis as unknown as Scope): boolean {
  return registry(scope)?.copies.has(copy) ?? false;
}

const trim = (path: string) => path.replace(/[\\/]+$/, "");

/**
 * "This device" proof: the copy's host has the same Paseo home as the app's built-in host, and the same machine
 * name or the built-in host's process is its parent (Paseo forks plugin servers from the daemon). Home alone could
 * match a remote host with the same user name and path.
 */
export function isThisDevice(device: DeviceInfo, desktop: DesktopHost): boolean {
  if (!desktop.home || trim(device.home) !== trim(desktop.home)) return false;
  if (desktop.pid !== null && (device.ppid === desktop.pid || device.pid === desktop.pid)) return true;
  if (desktop.hostname !== null && device.hostname === desktop.hostname) return true;
  return desktop.pid === null && desktop.hostname === null;
}

/** The registered copy on the computer the app runs on, if any. The one place that looks it up. */
export function findThisDevice(desktop: DesktopHost | null, scope: Scope = globalThis as unknown as Scope): RegisteredCopy | null {
  if (!desktop) return null;
  const found = registry(scope);
  if (!found) return null;
  for (const copy of found.copies) {
    if (copy.version === RENDEZVOUS_VERSION && isThisDevice(copy.device, desktop)) return copy;
  }
  return null;
}

/** "this Mac", "this PC", "this computer". */
export function deviceName(platform: string): string {
  if (platform === "darwin") return "this Mac";
  if (platform === "win32") return "this PC";
  return "this computer";
}

export type Choice =
  | { where: "device"; copy: RegisteredCopy; note: null }
  | { where: "host"; copy: null; note: string | null };

export interface ChooseInput {
  setting: TranscribeOn;
  /** The registered copy on this computer (findThisDevice), or null. */
  copy: RegisteredCopy | null;
  /** The message box's own host is this computer: the host already is "this device". */
  hostIsThisDevice: boolean;
  hostLabel: string;
  /** The app's built-in host (null on the web and phones). */
  desktop: DesktopHost | null;
  /** The host's cloud engine is on: Auto sends to the host, so every cloud call comes from the host (its key). */
  hostCloud?: boolean;
}

/**
 * Auto: this computer's copy when it's registered, answers and has a model ready; else the host, silently.
 * This Mac: the same, but when it can't the bar says so in plain words (only in the desktop app). Host: always the host.
 */
export async function chooseWhere(input: ChooseInput): Promise<Choice> {
  const { setting, copy } = input;
  if (setting === "host" || input.hostIsThisDevice) return { where: "host", copy: null, note: null };
  if (setting === "auto" && input.hostCloud) return { where: "host", copy: null, note: null };
  const name = deviceName(copy?.device.platform ?? input.desktop?.platform ?? "");
  const fallback = (why: string): Choice => ({ where: "host", copy: null, note: setting === "this-device" ? `${why}, so this runs on ${input.hostLabel}.` : null });
  // No desktop app (a phone, a browser): there's no Mac here to talk about. The host does it, with no note, whatever
  // the setting says (it's kept per host and was likely chosen on the Mac).
  if (!input.desktop) return { where: "host", copy: null, note: null };
  if (!copy) return fallback(`Dictation isn't installed in ${name === "this Mac" ? "your Mac" : name}'s Paseo`);
  try {
    const status = await copy.engine.status({});
    if (status.problem || !status.model || status.state === "failed") return fallback(`${capital(name)} has no speech model ready`);
  } catch {
    return fallback(`${capital(name)} didn't answer`);
  }
  return { where: "device", copy, note: null };
}

const capital = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

/**
 * Recordings that moved to the host mid-way leave their first parts on this computer, listed there as interrupted.
 * Once the host's copy is done (or its text was used), cancelling the leftover lets the normal 24 h cleanup delete it.
 * Returns the ids to cancel on this computer's copy.
 */
export function movedLeftovers(host: readonly RecordingSummary[], device: readonly RecordingSummary[]): string[] {
  const finished = new Set(host.filter((rec) => rec.state === "done" || rec.insertedAt !== undefined).map((rec) => rec.id));
  return device.filter((rec) => finished.has(rec.id) && rec.state !== "cancelled" && rec.insertedAt === undefined).map((rec) => rec.id);
}

/**
 * The message box's host's "Transcribe on", or "auto" when it can't be read. The RPC takes `{}`: Paseo parses every
 * input against its contract, so a call with no input is refused, and that once made every setting read as Auto.
 */
export async function savedSetting(read: ((input: Record<string, never>) => Promise<{ transcribeOn: TranscribeOn }>) | null): Promise<TranscribeOn> {
  if (!read) return "auto";
  return read({}).then((value) => value.transcribeOn, () => "auto" as const);
}
