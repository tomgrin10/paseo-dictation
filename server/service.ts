// Puts the core, the engine and the socket together for this plugin's server.
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { barAction, transcribeOn as transcribeOnSchema, type BarAction, type DeviceInfo, type DictationSettings, type EngineStatusInfo, type ModelInfo, type RecordingSummary, type TranscribeOn } from "../shared/contracts.ts";
import { CATALOG, catalogEntry, choiceLabel, handlesChoice, type CatalogEntry } from "./dictation-core/catalog.ts";
import { createDownloader, type Downloader } from "./dictation-core/download.ts";
import { createDictationCore, RETENTION_MS, type DictationCore, type Engine, type Recording } from "./dictation-core/index.ts";
import { createWorkerEngine, type EngineTarget, type WorkerEngine } from "./dictation-core/engine.ts";
import { findSherpa, locate, megabytes, modelDirs, paseoHome, resolveModel, type PluginChoice, type ResolvedModel } from "./dictation-core/model.ts";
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
  log?: (message: string) => void;
  /** Tests swap in their own models. */
  catalog?: CatalogEntry[];
}

/** This plugin's settings that aren't "Transcribe on" (#7 owns that key in the same file). */
interface Choices extends PluginChoice {
  mainAction: BarAction;
  enterKey: BarAction;
  moreModels: boolean;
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
  readonly downloads: Downloader;
  readonly catalog: CatalogEntry[];
  /** Read from settings.json at start and kept current by every change, so the engine reads it without a disk hit. */
  private choices: Choices = { mainAction: "send", enterKey: "send", moreModels: false };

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
    this.settings = new SettingsFile(join(this.root, "settings.json"));
    this.catalog = options.catalog ?? CATALOG;
    this.downloads = createDownloader({
      dir: modelDirs(this.home).plugin,
      entry: (id) => catalogEntry(id, this.catalog),
      onProgress: (progress) => { if (progress.state === "done" || progress.state === "failed") this.log(`download ${progress.id}: ${progress.state}${progress.error ? ` (${progress.error})` : ""}`); },
    });
    this.core = createDictationCore({ root: this.root, engine: this.engine, log: this.log });
  }

  private resolve(): ResolvedModel {
    return resolveModel({ home: this.home, choice: this.choices, catalog: this.catalog });
  }

  private target(): EngineTarget {
    const resolved = this.resolve();
    this.language = resolved.language;
    return { spec: resolved.spec, helper: resolved.helper ?? null, language: resolved.language, sherpa: findSherpa(), ...(resolved.problem ? { problem: resolved.problem } : {}) };
  }

  private busy(): boolean {
    if (this.core.queued() > 0) return true;
    const cutoff = Date.now() - ACTIVE_MS;
    return this.core.list().some((rec) => (rec.state === "recording" || rec.state === "transcribing") && rec.updatedAt > cutoff);
  }

  async start(): Promise<void> {
    this.choices = parseChoices(await this.settings.read());
    await this.core.ready();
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
    const resolved = this.resolve();
    this.language = resolved.language;
    return {
      state: engine?.state ?? (resolved.spec ? "unloaded" : "failed"),
      model: engine?.model ?? resolved.spec?.label ?? null,
      language: resolved.language,
      languageChoice: resolved.choice,
      mismatch: resolved.mismatch ?? null,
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

  /** The model and language choices, the buttons, and every model with whether it's downloaded. */
  dictationSettings(): DictationSettings {
    const resolved = this.resolve();
    const dirs = modelDirs(this.home);
    const progress = new Map(this.downloads.progress().map((item) => [item.id, item]));
    const choice = resolved.choice ?? this.choices.language ?? "auto";
    const needs = resolved.helperMissing ? catalogEntry(resolved.helperMissing, this.catalog) : undefined;
    const models: ModelInfo[] = this.catalog.map((entry) => {
      const found = locate(entry, dirs);
      const download = progress.get(entry.id);
      return {
        id: entry.id,
        label: entry.label,
        description: entry.description,
        bytes: entry.bytes,
        handles: entry.handles,
        choices: entry.choices.map((item) => ({ id: item.id, label: choiceLabel(item.id), ...(item.helper ? { needs: item.helper.model } : {}), ...(item.recommended ? { recommended: true } : {}) })),
        ...(entry.credit ? { credit: entry.credit } : {}),
        handlesChoice: handlesChoice(entry, this.choices.language ?? choice),
        files: found?.owner ?? "none",
        ...(download && download.state !== "done" ? { download: { state: download.state, received: download.received, total: download.total, ...(download.error ? { error: download.error } : {}) } } : {}),
      };
    });
    return {
      model: this.choices.model ?? null,
      language: this.choices.language ?? null,
      mainAction: this.choices.mainAction,
      enterKey: this.choices.enterKey,
      moreModels: this.choices.moreModels,
      effective: {
        model: resolved.spec?.id ?? null,
        label: resolved.spec?.label ?? null,
        language: resolved.choice,
        languageLabel: resolved.choice ? choiceLabel(resolved.choice) : null,
        from: resolved.from,
        ...(resolved.mismatch ? { mismatch: resolved.mismatch } : {}),
        ...(resolved.problem ? { problem: resolved.problem } : {}),
        ...(needs ? { needs: { id: needs.id, label: needs.label, bytes: needs.bytes } } : {}),
        ...(resolved.helper ? { helper: resolved.helper.label } : {}),
      },
      models,
    };
  }

  /**
   * Changes this plugin's choices (null clears one, back to Paseo's setting). A model or language change switches the
   * engine now when it's loaded: parts it already has finish on the old model, which unloads before the new one loads.
   */
  async setDictationSettings(patch: { model?: string | null; language?: string | null; mainAction?: BarAction; enterKey?: BarAction; moreModels?: boolean }, by = "settings"): Promise<DictationSettings> {
    if (patch.model && !catalogEntry(patch.model, this.catalog)) throw new Error(`"${patch.model}" isn't a model this plugin lists. dictation_models lists them.`);
    if (patch.language && !this.catalog.some((entry) => entry.choices.some((item) => item.id === patch.language))) throw new Error(`"${patch.language}" isn't a language choice any model offers.`);
    const saved = await this.settings.update({
      ...(patch.model !== undefined ? { model: patch.model ?? undefined } : {}),
      ...(patch.language !== undefined ? { language: patch.language ?? undefined } : {}),
      ...(patch.mainAction ? { mainAction: barAction.parse(patch.mainAction) } : {}),
      ...(patch.enterKey ? { enterKey: barAction.parse(patch.enterKey) } : {}),
      ...(typeof patch.moreModels === "boolean" ? { moreModels: patch.moreModels } : {}),
    });
    const before = JSON.stringify([this.choices.model, this.choices.language]);
    this.choices = parseChoices(saved);
    await this.audit({ what: "settings", ...patch, by });
    if (before !== JSON.stringify([this.choices.model, this.choices.language])) void this.switchEngine();
    return this.dictationSettings();
  }

  /** Loads the new choice now if a model is loaded; otherwise it loads on the next dictation. */
  private async switchEngine(): Promise<void> {
    const engine = await this.engine.status?.();
    if (engine?.state !== "ready" && engine?.state !== "loading") return;
    const result = await this.warm();
    if (!result.ok) this.log(`switch: ${result.problem}`);
  }

  /** What a download or delete would do, in plain words, before anything happens (the tools' plan step). */
  planModel(action: "download" | "delete", id: string): string {
    const entry = catalogEntry(id, this.catalog);
    if (!entry) throw new Error(`"${id}" isn't a model this plugin lists. dictation_models lists them.`);
    const found = locate(entry, modelDirs(this.home));
    if (action === "download") {
      if (found) throw new Error(`${entry.label} is already downloaded.`);
      const from = "archive" in entry.source ? entry.source.archive.url : entry.source.files[0]?.url ?? "";
      const credit = entry.credit ? ` By ${entry.credit.name}, ${entry.credit.license} (${entry.credit.url}).` : "";
      return `Downloads ${entry.label} (${megabytes(entry.bytes)}) from ${new URL(from).host} into this plugin's models folder.${credit} Model weights only: audio never leaves this machine.`;
    }
    this.checkDelete(entry, found?.owner);
    if (!found) return `${entry.label} isn't downloaded; there's nothing to delete.`;
    return `Deletes ${entry.label}'s files (${megabytes(entry.bytes)}) from this plugin's models folder. Downloading it again takes a while.`;
  }

  /** Starts downloading a listed model into this plugin's folder. Returns at once; the settings show progress. */
  async downloadModel(id: string, by: string): Promise<DictationSettings> {
    this.planModel("download", id);
    this.downloads.start(id);
    await this.audit({ what: "model-download", id, by });
    return this.dictationSettings();
  }

  /** Deletes this plugin's copy of a model. Paseo's own downloads are Paseo's; the model in use stays until you switch. */
  async deleteModel(id: string, by: string): Promise<DictationSettings> {
    this.planModel("delete", id);
    await this.downloads.remove(id);
    await this.audit({ what: "model-delete", id, by });
    return this.dictationSettings();
  }

  private checkDelete(entry: CatalogEntry, owner: "paseo" | "plugin" | undefined): void {
    if (owner === "paseo") throw new Error(`${entry.label} is Paseo's own download; delete it in Paseo's Settings, under Dictation.`);
    if (owner && this.resolve().spec?.id === entry.id) throw new Error(`${entry.label} is the model in use. Pick another model first, then delete it.`);
  }

  /** Every model download, delete and settings change, one JSON line each, in <PASEO_HOME>/dictation/audit.jsonl. */
  private async audit(entry: Record<string, unknown>): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await appendFile(join(this.root, "audit.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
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
    await this.socket?.close();
    this.engine.unload?.();
    await this.core.close();
  }
}

/** settings.json as this plugin's choices; anything unreadable falls back to the defaults. */
export function parseChoices(values: Record<string, unknown>): Choices {
  const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  const action = (value: unknown): BarAction => (value === "edit" ? "edit" : "send");
  const model = text(values.model);
  const language = text(values.language);
  return { ...(model ? { model } : {}), ...(language ? { language } : {}), mainAction: action(values.mainAction), enterKey: action(values.enterKey), moreModels: values.moreModels === true };
}

export { megabytes };
