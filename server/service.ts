// Puts the core, the engine and the socket together for this plugin's server.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { transcribeOn as transcribeOnSchema, type DeviceInfo, type EngineStatusInfo, type RecordingSummary, type TranscribeOn } from "../shared/contracts.ts";
import { createDictationCore, RETENTION_MS, type DictationCore, type Engine, type Recording } from "./dictation-core/index.ts";
import { createWorkerEngine, type EngineTarget, type WorkerEngine } from "./dictation-core/engine.ts";
import { findSherpa, paseoHome, resolveModel } from "./dictation-core/model.ts";
import { serveSocket, type SocketServer } from "./dictation-core/socket.ts";

const SWEEP_MS = 30 * 60_000;
/** A recording with no new chunk for this long is treated as abandoned for keeping the engine warm. */
const ACTIVE_MS = 2 * 60_000;

export const secondsOf = (rec: Recording) => Math.round(rec.chunks.reduce((n, chunk) => n + chunk.bytes, 0) / 32_000);

export function summarize(rec: Recording, retentionMs = RETENTION_MS): RecordingSummary {
  const since = rec.insertedAt ?? (rec.state === "cancelled" ? rec.cancelledAt : undefined);
  return {
    id: rec.id,
    createdAt: rec.createdAt,
    state: rec.state,
    text: rec.text,
    seconds: secondsOf(rec),
    pending: rec.chunks.filter((chunk) => chunk.state === "pending").length,
    source: rec.source,
    ...(rec.error ? { error: rec.error } : {}),
    ...(rec.insertedAt ? { insertedAt: rec.insertedAt } : {}),
    ...(since !== undefined ? { deletesAt: since + retentionMs } : {}),
  };
}

/** A command prefix from PASEO_DICTATION_LAUNCH: a JSON array, or words split on spaces. */
export function parseLaunch(raw: string | undefined): string[] | undefined {
  const text = raw?.trim();
  if (!text) return undefined;
  if (text.startsWith("[")) {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed) || !parsed.every((part) => typeof part === "string")) throw new Error("PASEO_DICTATION_LAUNCH must be a JSON array of strings");
    return parsed;
  }
  return text.split(/\s+/);
}

export interface DictationServiceOptions {
  home?: string;
  engine?: Engine & Partial<Pick<WorkerEngine, "status" | "warm" | "unload">>;
  serveSocket?: boolean;
  log?: (message: string) => void;
}

export class DictationService {
  readonly home: string;
  readonly root: string;
  readonly core: DictationCore;
  private readonly engine: Engine & Partial<Pick<WorkerEngine, "status" | "warm" | "unload">>;
  private socket: SocketServer | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private language = "";
  private readonly log: (message: string) => void;

  private readonly options: DictationServiceOptions;

  constructor(options: DictationServiceOptions = {}) {
    this.options = options;
    this.home = options.home ?? paseoHome();
    this.root = join(this.home, "dictation");
    this.log = options.log ?? (() => undefined);
    const launch = parseLaunch(process.env.PASEO_DICTATION_LAUNCH);
    this.engine = options.engine ?? createWorkerEngine({
      dir: this.root,
      target: () => this.target(),
      busy: () => this.busy(),
      ...(launch ? { launch } : {}),
      log: this.log,
    });
    this.core = createDictationCore({ root: this.root, engine: this.engine, log: this.log });
  }

  private target(): EngineTarget {
    const resolved = resolveModel({ home: this.home });
    this.language = resolved.language;
    return { spec: resolved.spec, language: resolved.language, sherpa: findSherpa(), ...(resolved.problem ? { problem: resolved.problem } : {}) };
  }

  private busy(): boolean {
    if (this.core.queued() > 0) return true;
    const cutoff = Date.now() - ACTIVE_MS;
    return this.core.list().some((rec) => (rec.state === "recording" || rec.state === "transcribing") && rec.updatedAt > cutoff);
  }

  async start(): Promise<void> {
    await this.core.ready();
    await this.sweep();
    this.sweepTimer = setInterval(() => void this.sweep(), SWEEP_MS);
    this.sweepTimer.unref?.();
    if (this.options.serveSocket !== false) {
      this.socket = await serveSocket(join(this.root, "engine.sock"), this.core, { status: () => this.status() }, this.log).catch((error) => {
        this.log(`socket: ${error.message}`);
        return null;
      });
    }
  }

  async sweep(): Promise<string[]> {
    const gone = await this.core.sweep().catch((error) => { this.log(`sweep: ${error.message}`); return []; });
    if (gone.length) this.log(`deleted ${gone.length} recording(s) whose text was used over 24 h ago`);
    return gone;
  }

  list(): RecordingSummary[] {
    return this.core.list().map((rec) => summarize(rec));
  }

  require(id: string): RecordingSummary {
    const rec = this.core.get(id);
    if (!rec) throw new Error("That recording doesn't exist (it may have been deleted).");
    return summarize(rec);
  }

  async warm(): Promise<{ ok: boolean; problem: string | null }> {
    try {
      await this.engine.warm?.();
      return { ok: true, problem: null };
    } catch (error) {
      return { ok: false, problem: (error as Error).message };
    }
  }

  async status(): Promise<EngineStatusInfo> {
    const engine = await this.engine.status?.();
    const resolved = resolveModel({ home: this.home });
    this.language = resolved.language;
    return {
      state: engine?.state ?? (resolved.spec ? "unloaded" : "failed"),
      model: engine?.model ?? resolved.spec?.label ?? null,
      language: resolved.language,
      pid: engine?.pid ?? null,
      rssBytes: engine?.rssBytes ?? null,
      loadMs: engine?.loadMs ?? null,
      lastMs: engine?.lastMs ?? null,
      problem: engine?.problem ?? resolved.problem ?? null,
      queued: this.core.queued(),
      root: this.root,
      socket: this.socket?.path ?? null,
    };
  }

  /** Which computer this copy runs on: the app matches it against its own built-in host (client/devices.ts). */
  device(): DeviceInfo {
    return { platform: process.platform, home: this.home, hostname: hostname(), pid: process.pid, ppid: process.ppid };
  }

  /** "Transcribe on" for dictation started from this host's message boxes. Kept in `<root>/settings.json`. */
  async transcribeOn(): Promise<TranscribeOn> {
    try {
      const saved = JSON.parse(await readFile(join(this.root, "settings.json"), "utf8")) as { transcribeOn?: unknown };
      return transcribeOnSchema.catch("auto").parse(saved.transcribeOn);
    } catch {
      return "auto";
    }
  }

  async setTranscribeOn(value: TranscribeOn): Promise<TranscribeOn> {
    const next = transcribeOnSchema.parse(value);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const path = join(this.root, "settings.json");
    let saved: Record<string, unknown> = {};
    try { saved = JSON.parse(await readFile(path, "utf8")); } catch { /* first write */ }
    const temp = `${path}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify({ ...saved, transcribeOn: next }, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, path);
    return next;
  }

  /** Writes the recording as a .wav next to it and returns the path (for agents). */
  async exportWav(id: string): Promise<string> {
    const wav = await this.core.wav(id);
    const dir = join(this.root, "exports");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `dictation-${id}.wav`);
    await writeFile(path, wav, { mode: 0o600 });
    return path;
  }

  async stop(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    await this.socket?.close();
    this.engine.unload?.();
    await this.core.close();
  }
}
