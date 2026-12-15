// Puts the core, the engine and the socket together for this plugin's server.
import { mkdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { transcribeOn as transcribeOnSchema, type DeviceInfo, type EngineStatusInfo, type RecordingSummary, type TranscribeOn } from "../shared/contracts.ts";
import { createDictationCore, RETENTION_MS, type DictationCore, type Engine, type Recording } from "./dictation-core/index.ts";
import { createWorkerEngine, type EngineTarget, type WorkerEngine } from "./dictation-core/engine.ts";
import { findSherpa, paseoHome, readPaseoConfig, resolveModel, type ResolvedModel } from "./dictation-core/model.ts";
import { endpointPort, startEndpoint } from "./endpoint.ts";
import { PaseoLink, type SttSetting } from "./paseo-link.ts";
import { serveSocket, type SocketServer } from "./dictation-core/socket.ts";
import { secondsOf } from "./dictation-core/queue.ts";
import { SettingsFile } from "./settings-file.ts";

const SWEEP_MS = 30 * 60_000;
/** A recording with no new chunk for this long is treated as abandoned for keeping the engine warm. */
const ACTIVE_MS = 2 * 60_000;

export { secondsOf };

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
  /** The local endpoint's port (default PASEO_DICTATION_PORT or 6790). */
  port?: number;
  log?: (message: string) => void;
}

export class DictationService {
  readonly home: string;
  readonly root: string;
  readonly core: DictationCore;
  /** This plugin's settings file on this host, shared by every setting (server/settings-file.ts). */
  readonly settings: SettingsFile;
  private readonly engine: Engine & Partial<Pick<WorkerEngine, "status" | "warm" | "unload">>;
  private socket: SocketServer | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private language = "";
  private readonly log: (message: string) => void;

  private readonly options: DictationServiceOptions;
  readonly link: PaseoLink;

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
    this.settings = new SettingsFile(join(this.root, "settings.json"));
    const engine = this.engine;
    this.core = createDictationCore({
      root: this.root,
      engine: { transcribe: (pcm) => engine.transcribe(pcm).catch(async (error) => { await this.checkEngine(); throw error; }) },
      log: this.log,
    });
    const port = options.port ?? endpointPort();
    this.link = new PaseoLink({
      root: this.root,
      port,
      engineProblem: () => this.engineProblem(),
      listen: (key) => startEndpoint({ core: this.core, key, port, problem: () => this.servable(), log: this.log }),
      log: this.log,
    });
  }

  /** Paseo's model setting; while Paseo's dictation points at this plugin, the model it had before. */
  resolved(): ResolvedModel {
    const config = readPaseoConfig(this.home);
    const stt = this.link.modelSetting(config.features?.dictation?.stt as SttSetting | undefined);
    return resolveModel({ home: this.home, config: { ...config, features: { ...config.features, dictation: { ...config.features?.dictation, stt: stt as { provider?: string; model?: string; language?: string } | undefined } } } });
  }

  /** Why the engine can't transcribe right now, or null. */
  async engineProblem(): Promise<string | null> {
    const engine = await this.engine.status?.();
    if (engine?.state === "failed") return engine.problem ?? "The speech engine couldn't start.";
    if (!this.options.engine) {
      const resolved = this.resolved();
      if (resolved.problem) return resolved.problem;
      if (!findSherpa()) return "The speech engine that ships with Paseo wasn't found.";
    }
    return null;
  }

  /** Before the endpoint queues audio: a failed engine gets one fresh start, so a fixed problem clears on its own. */
  async servable(): Promise<string | null> {
    let problem = await this.engineProblem();
    if (problem && (await this.engine.status?.())?.state === "failed") {
      problem = await this.engine.warm?.().then(() => null, (error: Error) => error.message) ?? problem;
    }
    // Paseo's dictation must not keep pointing at an engine that can't run: let go of it now.
    // Deferred, so this request still gets its answer before the endpoint closes.
    if (problem) setImmediate(() => void this.link.engineDown(problem));
    return problem;
  }

  private async checkEngine(): Promise<void> {
    const engine = await this.engine.status?.();
    if (engine?.state === "failed") await this.link.engineDown(engine.problem ?? "The speech engine couldn't start.");
  }

  private target(): EngineTarget {
    const resolved = this.resolved();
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
    await this.link.load();
    await this.sweep();
    this.sweepTimer = setInterval(() => void this.sweep(), SWEEP_MS);
    this.sweepTimer.unref?.();
    if (this.options.serveSocket !== false) {
      this.socket = await serveSocket(join(this.root, "engine.sock"), this.core, { status: () => this.status(), warm: () => this.warm() }, this.log).catch((error) => {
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
    const resolved = this.resolved();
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
      line: this.core.queue(),
      root: this.root,
      socket: this.socket?.path ?? null,
    };
  }

  /** Which computer this copy runs on: the app matches it against its own built-in host (client/devices.ts). */
  device(): DeviceInfo {
    return { platform: process.platform, home: this.home, hostname: hostname(), pid: process.pid, ppid: process.ppid };
  }

  /** "Transcribe on" for dictation started from this host's message boxes (in `settings`). */
  async transcribeOn(): Promise<TranscribeOn> {
    return transcribeOnSchema.catch("auto").parse((await this.settings.read()).transcribeOn);
  }

  async setTranscribeOn(value: TranscribeOn): Promise<TranscribeOn> {
    const next = transcribeOnSchema.parse(value);
    await this.settings.update({ transcribeOn: next });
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
    await this.link.stop();
    await this.socket?.close();
    this.engine.unload?.();
    await this.core.close();
  }
}
