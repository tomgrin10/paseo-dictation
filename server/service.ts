// Puts the core, the engine and the socket together for this plugin's server.
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { barAction, transcribeOn as transcribeOnSchema, type BarAction, type DeviceInfo, type DictationSettings, type EngineStatusInfo, type ModelInfo, type RecordingSummary, type TranscribeOn } from "../shared/contracts.ts";
import { CATALOG, catalogEntry, choiceLabel, handlesChoice, languagesLabel, MAX_LANGUAGES, offeredChoices, parseLanguages, type CatalogEntry } from "./dictation-core/catalog.ts";
import { createDownloader, type Downloader } from "./dictation-core/download.ts";
import { createDictationCore, RETENTION_MS, type DictationCore, type Engine, type Recording } from "./dictation-core/index.ts";
import { createWorkerEngine, type EngineTarget, type WorkerEngine } from "./dictation-core/engine.ts";
import { findSherpa, locate, megabytes, modelDirs, paseoHome, readPaseoConfig, resolveModel, type PluginChoice, type ResolvedModel } from "./dictation-core/model.ts";
import { endpointPort, startEndpoint } from "./endpoint.ts";
import { PaseoLink, type SttSetting } from "./paseo-link.ts";
import { serveSocket, type SocketServer } from "./dictation-core/socket.ts";
import { secondsOf } from "./dictation-core/queue.ts";
import { SettingsFile } from "./settings-file.ts";
import type { CloudFallback, CloudProvider, CloudStreamOptions, KeyCheck, UsageLine } from "./dictation-core/cloud.ts";
import { CloudKeys, keyShape } from "./cloud-keys.ts";
import { cloudProviders } from "./cloud-providers.ts";
import { PERIODS, UsageStore, startOf, usageSummary, type UsagePeriod, type UsageSummary } from "./usage.ts";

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
    ...(rec.via ? { via: rec.via } : {}),
    ...(rec.note ? { note: rec.note } : {}),
    ...(rec.cloudFallback ? { cloudFallback: rec.cloudFallback } : {}),
    ...(rec.dir ? { dir: rec.dir } : {}),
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
  /** How often changes made outside this plugin are looked for, while a window watches the settings. */
  settingsCheckMs?: number;
  /** Tests swap in their own models. */
  catalog?: CatalogEntry[];
  /** The cloud engine's providers (default: cloudProviders(), none until one ships). */
  providers?: CloudProvider[];
}

/** This plugin's settings that aren't "Transcribe on" (#7 owns that key in the same file). */
interface Choices extends PluginChoice {
  mainAction: BarAction;
  enterKey: BarAction;
  moreModels: boolean;
  /** The cloud provider whose key was saved last: with its key, it's the default engine. */
  cloudProvider?: string;
  /** The cost page's period (a view choice, kept on the server). */
  usagePeriod: UsagePeriod;
  /** The price per hour set in Settings; absent: the provider's published one. */
  cloudRateUsdPerHour?: number;
  /** Words to help the cloud engine (names, jargon), sent as its context; nothing else is ever sent. */
  cloudTerms?: string[];
  /** The monthly spend cap in US dollars; absent: off. */
  cloudCapUsd?: number;
  /** An explicit pick of the engine; absent: the default (the cloud engine once it's the default, else local). */
  engine?: "cloud" | "local";
}

const SETTINGS_CHECK_MS = 15_000;
/** Limits for the cloud terms list (Soniox takes a few thousand words of context; this stays well inside it). */
const MAX_TERMS = 200;
const MAX_TERM = 100;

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
  private choices: Choices = { mainAction: "send", enterKey: "send", moreModels: false, usagePeriod: "day" };

  private readonly settingsWatchers = new Set<(settings: DictationSettings) => void>();
  /** What the watchers have, as JSON: only a difference is sent. */
  private settingsSent = "";
  private settingsTimer: ReturnType<typeof setInterval> | null = null;
  private progressSent = 0;

  private readonly options: DictationServiceOptions;
  readonly link: PaseoLink;
  readonly providers: CloudProvider[];
  private readonly keys: CloudKeys;
  /** One line per closed cloud stream (server/usage.ts). */
  readonly usage: UsageStore;
  /**
   * This month's cloud spend in US dollars, for the cap. The cost store (server/usage.ts) sets it; until then 0.
   * Read at start, after every usage line and on every cap change, so opening a stream never waits on disk.
   */
  monthSpend: () => Promise<number> = async () => 0;
  private spentUsd = 0;
  /** The last key check's answer, shown under the key field. Never the key. */
  private lastCheck: { provider: string; ok: boolean; message: string } | null = null;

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
      onProgress: (progress) => {
        if (progress.state === "done" || progress.state === "failed") this.log(`download ${progress.id}: ${progress.state}${progress.error ? ` (${progress.error})` : ""}`);
        // While bytes arrive this comes four times a second; once is enough to watch.
        else if (progress.state === "downloading" && Date.now() - this.progressSent < 1_000) return;
        this.progressSent = Date.now();
        this.settingsChanged();
      },
    });
    const engine = this.engine;
    this.providers = options.providers ?? cloudProviders(process.env, this.log);
    this.keys = new CloudKeys(this.root);
    this.usage = new UsageStore(join(this.root, "usage.jsonl"));
    // The spend cap reads this month's spend from the cost store, at the rate the page shows.
    this.monthSpend = () => this.usage.spentUsd(startOf("month", Date.now()), this.usageRate()?.usdPerHour ?? 0);
    this.core = createDictationCore({
      root: this.root,
      live: {
        open: (callbacks) => this.openCloud(callbacks),
        label: () => this.cloudEngine()?.label ?? "The cloud engine",
        why: () => this.capWords(),
      },
      onUsage: (line) => this.usageLine(line),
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

  /** The cloud provider in use: one that's chosen and has a key. Null: the local model does everything. */
  cloudEngine(): CloudProvider | null {
    const provider = this.providers.find((item) => item.id === this.choices.cloudProvider);
    if (!provider || !this.keys.has(provider.id)) return null;
    if (this.choices.engine === "local") return null;
    if (this.choices.engine === "cloud") return provider;
    // Saving the key is the opt-in: a keyed provider is the default (orchestrator 12-16).
    return provider;
  }

  /** The providers a person sees: all of them, except one hidden until its key is saved (Soniox). */
  private shownProviders(): CloudProvider[] {
    return this.providers.filter((provider) => !provider.hiddenWithoutKey || this.keys.has(provider.id));
  }

  /** A stream for a new recording when the cloud engine is set (read the key now, never kept in memory). */
  private openCloud(callbacks: Pick<CloudStreamOptions, "onText" | "onError">) {
    const provider = this.cloudNow();
    if (!provider) return null;
    // Keeps the cap current for the next one (a new month starts at 0).
    void this.refreshSpend();
    const terms = this.choices.cloudTerms;
    const language = this.cloudLanguage(provider);
    const languages = this.choices.languages;
    return this.keys.read(provider.id).then((key) => provider.open({ key, language, sampleRate: 16_000, ...(terms?.length ? { terms } : {}), ...(languages?.length ? { languages } : {}), ...callbacks }));
  }

  /** The provider a new recording streams to: the cloud engine, unless the cap keeps it local. One decision for both. */
  private cloudNow(): CloudProvider | null {
    const provider = this.cloudEngine();
    return provider && !this.capReached() ? provider : null;
  }

  /** The language sent to a provider: the person's, when it takes it and it's one of their languages; else detection (within their languages). */
  private cloudLanguage(provider: CloudProvider): string {
    const chosen = this.choices.language;
    return chosen && provider.languages.includes(chosen) ? chosen : provider.languages.includes("auto") ? "auto" : provider.languages[0] ?? "auto";
  }

  /** What settings' `effective.now` says: the engine and language openCloud (or else the local model) runs next. */
  private engineNow(resolved: ResolvedModel): NonNullable<DictationSettings["effective"]["now"]> {
    const provider = this.cloudNow();
    if (provider) {
      const language = this.cloudLanguage(provider);
      return { via: "cloud", label: provider.label, language, languageLabel: choiceLabel(language) };
    }
    return { via: "local", label: resolved.spec?.label ?? null, language: resolved.choice ?? null, languageLabel: resolved.choice ? choiceLabel(resolved.choice) : null };
  }

  private chosenProvider(): CloudProvider | null {
    return this.providers.find((item) => item.id === this.choices.cloudProvider) ?? null;
  }

  private capReached(): boolean {
    const cap = this.choices.cloudCapUsd;
    return cap !== undefined && this.spentUsd >= cap;
  }

  /** Why the cap keeps a recording local (the bar builds its words from it); null when it doesn't. */
  private capWords(): CloudFallback | null {
    const provider = this.cloudEngine();
    if (!provider || !this.capReached()) return null;
    return { provider: provider.label, reason: "cap" };
  }

  /** Reads this month's spend again (the cap). */
  async refreshSpend(): Promise<void> {
    try { this.spentUsd = await this.monthSpend(); } catch (error) { this.log(`cloud spend: ${(error as Error).message}`); }
    this.settingsChanged();
  }

  /** One line per closed cloud stream: the cost store keeps it (recordUsage), then the cap reads the new total. */
  private usageLine(line: UsageLine): void {
    void this.recordUsage(line).catch((error) => this.log(`usage: ${error.message}`)).then(() => this.refreshSpend());
  }

  /** Keeps a usage line; the cost store (server/usage.ts) replaces this. */
  protected async recordUsage(line: UsageLine): Promise<void> {
    await this.usage.append(line);
  }

  /**
   * Saves (or with null, deletes) a provider's key. Saving makes it the default engine. The key is checked for shape
   * only and never repeated in an error, a log or the audit line.
   */
  async setCloudKey(providerId: string, key: string | null, by: string): Promise<DictationSettings> {
    const provider = this.providers.find((item) => item.id === providerId);
    if (!provider) throw new Error(`"${providerId}" isn't a cloud provider this plugin has.${this.providers.length ? ` It has: ${this.providers.map((item) => item.id).join(", ")}.` : " None is set up yet."}`);
    if (key === null) {
      await this.keys.clear(provider.id);
      if (this.choices.cloudProvider === provider.id) this.choices = parseChoices(await this.settings.update({ cloudProvider: undefined }));
      if (this.lastCheck?.provider === provider.id) this.lastCheck = null;
    } else {
      const value = keyShape(key);
      // A no-audio call first: a key the provider refuses isn't saved; one it couldn't check is, and Settings says so.
      const check: KeyCheck | null = provider.check ? await provider.check(value).catch(() => ({ ok: false, message: `${provider.label} couldn't be reached.` })) : null;
      if (check?.refused) throw new Error(check.message);
      await this.keys.set(provider.id, value);
      this.choices = parseChoices(await this.settings.update({ cloudProvider: provider.id }));
      this.lastCheck = check ? { provider: provider.id, ok: check.ok, message: check.message } : null;
    }
    await this.audit({ what: "cloud-key", provider: provider.id, key: key === null ? "cleared" : "set", by });
    this.settingsChanged();
    return this.dictationSettings();
  }

  /**
   * The rate costs are worked out with: Settings' price, else the provider's published one; null with neither. The
   * spend cap reads the same one.
   */
  usageRate(): UsageView["rate"] {
    if (this.choices.cloudRateUsdPerHour !== undefined) return { usdPerHour: this.choices.cloudRateUsdPerHour, source: "user" };
    const rate = this.cloudEngine()?.rate;
    return rate ? { usdPerHour: rate.usdPerHour, source: "published", from: rate.source } : null;
  }

  /** Cost over time for the plugin page and dictation_usage; null (hidden) while no cloud key is saved. */
  async dictationUsage(now = Date.now()): Promise<UsageView | null> {
    const provider = this.cloudEngine();
    if (!provider) return null;
    const rate = this.usageRate();
    // The monthly cap is the spend cap's setting (cloudCapUsd, absent: off).
    const capUsd = this.choices.cloudCapUsd ?? null;
    const summary = usageSummary(await this.usage.read(), { period: this.choices.usagePeriod, now, rate: rate ? { usdPerHour: rate.usdPerHour, source: rate.source } : { usdPerHour: 0, source: "published" }, capUsd });
    return { ...summary, provider: provider.label, rate };
  }

  /** The cost page's period and the price per hour (null: back to the published one). Audited like other settings. */
  async setUsage(patch: { period?: UsagePeriod; usdPerHour?: number | null }, by = "settings"): Promise<UsageView | null> {
    if (patch.period !== undefined && !PERIODS.includes(patch.period)) throw new Error(`The period is one of ${PERIODS.join(", ")}.`);
    if (typeof patch.usdPerHour === "number" && (!Number.isFinite(patch.usdPerHour) || patch.usdPerHour < 0 || patch.usdPerHour > 1000)) throw new Error("The rate is a price per hour of 0 or more, in US dollars (at most 1000).");
    const saved = await this.settings.update({
      ...(patch.period ? { usagePeriod: patch.period } : {}),
      ...(patch.usdPerHour !== undefined ? { cloudRateUsdPerHour: patch.usdPerHour ?? undefined } : {}),
    });
    this.choices = parseChoices(saved);
    await this.audit({ what: "usage", ...patch, by });
    // The spend cap counts at the same rate.
    if (patch.usdPerHour !== undefined) await this.refreshSpend();
    return this.dictationUsage();
  }

  /** Why the engine can't transcribe right now, or null. With the cloud engine set, the local model is only its fallback. */
  async engineProblem(): Promise<string | null> {
    if (this.cloudEngine()) return null;
    const engine = await this.engine.status?.();
    if (engine?.state === "failed") return engine.problem ?? "The speech engine couldn't start.";
    if (!this.options.engine) {
      const resolved = this.resolve();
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

  /**
   * This plugin's choice, else Paseo's model setting; while Paseo's dictation points at this plugin, Paseo's setting
   * is the model it had before (`PaseoLink.modelSetting`).
   */
  private resolve(): ResolvedModel {
    const config = readPaseoConfig(this.home);
    const stt = this.link.modelSetting(config.features?.dictation?.stt as SttSetting | undefined);
    const dictation = { ...config.features?.dictation, stt: stt as { provider?: string; model?: string; language?: string } | undefined };
    return resolveModel({ home: this.home, config: { ...config, features: { ...config.features, dictation } }, choice: this.choices, catalog: this.catalog });
  }

  private target(): EngineTarget {
    const resolved = this.resolve();
    this.language = resolved.language;
    return { spec: resolved.spec, helper: resolved.helper ?? null, language: resolved.language, allowed: resolved.allowed, sherpa: findSherpa(), ...(resolved.problem ? { problem: resolved.problem } : {}) };
  }

  private busy(): boolean {
    if (this.core.queued() > 0) return true;
    const cutoff = Date.now() - ACTIVE_MS;
    return this.core.list().some((rec) => (rec.state === "recording" || rec.state === "transcribing") && rec.updatedAt > cutoff);
  }

  async start(): Promise<void> {
    const saved = await this.settings.read();
    // Language and Your languages became one list (12-18): an old `language` key is folded into `languages` once.
    if ("language" in saved) {
      const languages = migrateLanguages(saved);
      this.choices = parseChoices(await this.settings.update({ language: undefined, languages }));
    } else this.choices = parseChoices(saved);
    await this.keys.load(this.providers.map((provider) => provider.id)).catch((error) => this.log(`cloud keys: ${error.message}`));
    await this.refreshSpend();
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
    // The cloud engine needs nothing loaded; the local model loads only if it has to take over.
    if (this.cloudEngine()) return { ok: true, problem: null };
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
      ...(this.shownProviders().length ? { cloud: this.cloudEngine()?.label ?? null } : {}),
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
        choices: offeredChoices(entry).map((item) => ({ id: item.id, label: choiceLabel(item.id), ...(item.helper ? { needs: item.helper.model } : {}), ...(item.recommended ? { recommended: true } : {}) })),
        ...(entry.credit ? { credit: entry.credit } : {}),
        handlesChoice: handlesChoice(entry, this.choices.language ?? choice),
        files: found?.owner ?? "none",
        ...(download && download.state !== "done" ? { download: { state: download.state, received: download.received, total: download.total, ...(download.error ? { error: download.error } : {}) } } : {}),
      };
    });
    return {
      model: this.choices.model ?? null,
      language: this.choices.language ?? null,
      languages: this.choices.languages ?? null,
      recentLanguages: this.choices.recentLanguages ?? null,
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
        now: this.engineNow(resolved),
      },
      models,
      // Built from the providers a person may see: none, and there's no cloud anything (no key field, no words).
      ...(this.shownProviders().length ? {
        cloud: {
          providers: this.shownProviders().map((provider) => ({ id: provider.id, label: provider.label, languages: provider.languages })),
          provider: this.choices.cloudProvider ?? null,
          hasKey: this.choices.cloudProvider ? this.keys.has(this.choices.cloudProvider) : false,
          ...(this.lastCheck && this.lastCheck.provider === this.choices.cloudProvider ? { check: { ok: this.lastCheck.ok, message: this.lastCheck.message } } : {}),
          terms: this.choices.cloudTerms ?? [],
          cap: this.choices.cloudCapUsd !== undefined ? { usd: this.choices.cloudCapUsd, spentUsd: this.spentUsd } : null,
          engine: this.choices.engine ?? null,
          isDefault: Boolean(this.chosenProvider() && this.keys.has(this.chosenProvider()!.id)),
          active: this.cloudEngine() !== null,
        },
      } : {}),
    };
  }

  /**
   * Calls back with the settings each time they change, whoever changed them. What changes outside this plugin (Paseo's
   * own dictation setting, a model Paseo downloaded) is looked for on this host's disk while anyone watches.
   */
  watchSettings(listener: (settings: DictationSettings) => void): () => void {
    this.settingsWatchers.add(listener);
    if (!this.settingsTimer) {
      this.settingsSent = JSON.stringify(this.dictationSettings());
      this.settingsTimer = setInterval(() => this.settingsChanged(), this.options.settingsCheckMs ?? SETTINGS_CHECK_MS);
      this.settingsTimer.unref?.();
    }
    return () => {
      this.settingsWatchers.delete(listener);
      if (this.settingsWatchers.size === 0 && this.settingsTimer) { clearInterval(this.settingsTimer); this.settingsTimer = null; }
    };
  }

  private settingsChanged(): void {
    if (this.settingsWatchers.size === 0) return;
    try {
      const settings = this.dictationSettings();
      const json = JSON.stringify(settings);
      if (json === this.settingsSent) return;
      this.settingsSent = json;
      for (const listener of [...this.settingsWatchers]) listener(settings);
    } catch (error) { this.log(`settings: ${(error as Error).message}`); }
  }

  /**
   * Changes this plugin's choices (null clears one, back to Paseo's setting). A model or language change switches the
   * engine now when it's loaded: parts it already has finish on the old model, which unloads before the new one loads.
   */
  async setDictationSettings(patch: { model?: string | null; language?: string | null; languages?: string[] | null; mainAction?: BarAction; enterKey?: BarAction; moreModels?: boolean; cloudTerms?: string[] | null; cloudCapUsd?: number | null; engine?: "cloud" | "local" | null }, by = "settings"): Promise<DictationSettings> {
    // "auto" (the bar menu's Auto, and agents') and null: no pick, the plugin chooses; the engine pick goes too.
    if (patch.model === "auto") patch = { ...patch, model: null };
    if (patch.model === null && patch.engine === undefined && this.choices.engine) patch = { ...patch, engine: null };
    // A local model picked by name (the bar menu, Settings, an agent) means the local engine, and it's stored, so it
    // sticks while a cloud key is saved; Auto (above) hands it back.
    if (typeof patch.model === "string" && patch.engine === undefined && this.chosenProvider()) patch = { ...patch, engine: "local" };
    if ((patch.cloudTerms !== undefined || patch.cloudCapUsd !== undefined || patch.engine !== undefined) && !this.providers.length) throw new Error("No cloud speech provider is available yet; dictation runs on the local model.");
    const terms = patch.cloudTerms ? [...new Set(patch.cloudTerms.map((term) => term.trim()).filter(Boolean))] : patch.cloudTerms;
    if (terms && terms.length > MAX_TERMS) throw new Error(`The cloud terms list holds at most ${MAX_TERMS} words or names.`);
    if (terms?.some((term) => term.length > MAX_TERM || /[\r\n]/.test(term))) throw new Error(`Each cloud term is one line of at most ${MAX_TERM} characters.`);
    if (patch.engine && patch.engine !== "cloud" && patch.engine !== "local") throw new Error('The engine is "cloud", "local" or null (the default).');
    if (patch.engine === "cloud" && !this.chosenProvider()) throw new Error("Save a cloud provider's key first (cloudProvider + cloudKeyFile).");
    if (typeof patch.cloudCapUsd === "number" && (!Number.isFinite(patch.cloudCapUsd) || patch.cloudCapUsd < 0 || patch.cloudCapUsd > 100_000)) throw new Error("The monthly cap is an amount of 0 or more, in US dollars.");
    if (patch.model && !catalogEntry(patch.model, this.catalog)) throw new Error(`"${patch.model}" isn't a model this plugin lists. dictation_models lists them.`);
    // One list (12-18): empty = Detect any language, one = that language, more = detect within them, null = Paseo's
    // language setting. The old `language` field maps onto it; both given must agree.
    const languages = patch.languages ? parseLanguages(patch.languages, this.catalog) : undefined;
    // A name it doesn't know is named, never dropped: nothing is saved.
    if (languages?.unknown.length) throw new Error(unknownLanguages(languages.unknown));
    if (languages && languages.codes.length > MAX_LANGUAGES) throw new Error(`The list holds at most ${MAX_LANGUAGES} languages.`);
    let list: string[] | null | undefined = patch.languages === undefined ? undefined : patch.languages === null ? null : languages!.codes;
    if (patch.language !== undefined) {
      const fromLanguage = this.languageAsList(patch.language);
      if (list !== undefined && JSON.stringify(list) !== JSON.stringify(fromLanguage)) {
        throw new Error(`language "${patch.language}" and languages (${list?.join(", ") ?? "null"}) disagree. Give languages alone: one list, empty for Detect.`);
      }
      list = fromLanguage;
    }
    const saved = await this.settings.update({
      ...(patch.model !== undefined ? { model: patch.model ?? undefined } : {}),
      ...(list !== undefined ? { languages: list ?? undefined } : {}),
      // The last list of two or more stays one tap away in the bar after a single pick (coordinator 12-18).
      ...(list !== undefined && (list?.length ?? 0) >= 2 ? { recentLanguages: list } : {}),
      ...(list !== undefined && (list?.length ?? 0) < 2 && (this.choices.languages?.length ?? 0) >= 2 ? { recentLanguages: this.choices.languages } : {}),
      ...(patch.mainAction ? { mainAction: barAction.parse(patch.mainAction) } : {}),
      ...(patch.enterKey ? { enterKey: barAction.parse(patch.enterKey) } : {}),
      ...(typeof patch.moreModels === "boolean" ? { moreModels: patch.moreModels } : {}),
      ...(terms !== undefined ? { cloudTerms: terms?.length ? terms : undefined } : {}),
      ...(patch.cloudCapUsd !== undefined ? { cloudCapUsd: patch.cloudCapUsd ?? undefined } : {}),
      ...(patch.engine !== undefined ? { engine: patch.engine ?? undefined } : {}),
    });
    const before = JSON.stringify([this.choices.model, this.choices.language, this.choices.languages]);
    this.choices = parseChoices(saved);
    // The terms go in the audit line by count only: they're the person's own words.
    const { cloudTerms: _terms, ...audited } = patch;
    await this.audit({ what: "settings", ...audited, ...(list !== undefined ? { languages: list } : {}), ...(terms !== undefined ? { cloudTerms: terms?.length ?? 0 } : {}), by });
    if (patch.cloudCapUsd !== undefined) await this.refreshSpend();
    if (before !== JSON.stringify([this.choices.model, this.choices.language, this.choices.languages])) void this.switchEngine();
    this.settingsChanged();
    return this.dictationSettings();
  }

  /**
   * The old `language` field as the one list: a code (or a retired mix) is that list, "auto" keeps a list of two or
   * more and is otherwise Detect any language, null is Paseo's language setting.
   */
  private languageAsList(language: string | null): string[] | null {
    if (language === null) return null;
    if (language === "auto") return (this.choices.languages?.length ?? 0) >= 2 ? this.choices.languages! : [];
    const parsed = parseLanguages(language.split("+"), this.catalog);
    if (parsed.unknown.length) throw new Error(unknownLanguages(parsed.unknown));
    return parsed.codes;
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
    this.settingsChanged();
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
    if (this.settingsTimer) clearInterval(this.settingsTimer);
    this.settingsWatchers.clear();
    await this.link.stop();
    await this.socket?.close();
    this.engine.unload?.();
    await this.core.close();
  }
}

/** settings.json as this plugin's choices; anything unreadable falls back to the defaults. */
/**
 * The one list from a settings file, old or new (12-18). A forced `language` outside the list joins it first, one inside
 * it moves first, a retired mix becomes its languages; Detect ("auto") with a list keeps the list and with none is
 * Detect any language (empty). No list and no language: undefined, Paseo's language setting.
 */
export function migrateLanguages(values: Record<string, unknown>): string[] | undefined {
  const list = Array.isArray(values.languages) ? parseLanguages(values.languages.filter((code): code is string => typeof code === "string")).codes : undefined;
  const language = typeof values.language === "string" && values.language ? values.language : undefined;
  if (!language) return list?.slice(0, MAX_LANGUAGES);
  if (language === "auto") return (list ?? []).slice(0, MAX_LANGUAGES);
  const forced = parseLanguages(language.split("+")).codes;
  return [...forced, ...(list ?? []).filter((code) => !forced.includes(code))].slice(0, MAX_LANGUAGES);
}

/** Names it doesn't know, each in quotes, in one line: `"Portugese" isn't a language it knows`. */
function unknownLanguages(names: string[]): string {
  const quoted = names.map((name) => `"${name}"`);
  const list = quoted.length === 1 ? quoted[0] : `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}`;
  return `${list} ${quoted.length === 1 ? "isn't a language" : "aren't languages"} it knows. Use a name like Portuguese or a code like pt.`;
}

export function parseChoices(values: Record<string, unknown>): Choices {
  const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  const action = (value: unknown): BarAction => (value === "edit" ? "edit" : "send");
  const model = text(values.model);
  // `languages` is the one list (absent: Paseo's language setting); `language` is derived from it for the resolver.
  const languages = migrateLanguages(values);
  const language = languages === undefined ? undefined : languages.length === 1 ? languages[0] : "auto";
  const recent = Array.isArray(values.recentLanguages) ? parseLanguages(values.recentLanguages.filter((code): code is string => typeof code === "string")).codes.slice(0, MAX_LANGUAGES) : [];
  const recentLanguages = recent.length >= 2 ? recent : undefined;
  const cloudProvider = text(values.cloudProvider);
  const rate = typeof values.cloudRateUsdPerHour === "number" && Number.isFinite(values.cloudRateUsdPerHour) && values.cloudRateUsdPerHour >= 0 ? values.cloudRateUsdPerHour : undefined;
  const usagePeriod = PERIODS.includes(values.usagePeriod as UsagePeriod) ? (values.usagePeriod as UsagePeriod) : "day";
  const cloudTerms = Array.isArray(values.cloudTerms) ? values.cloudTerms.filter((term): term is string => typeof term === "string" && term.trim() !== "").slice(0, MAX_TERMS) : [];
  const engine = values.engine === "cloud" || values.engine === "local" ? values.engine : undefined;
  const cap = typeof values.cloudCapUsd === "number" && Number.isFinite(values.cloudCapUsd) && values.cloudCapUsd >= 0 ? values.cloudCapUsd : undefined;
  return { ...(model ? { model } : {}), ...(language ? { language } : {}), ...(languages ? { languages } : {}), ...(recentLanguages ? { recentLanguages } : {}), ...(cloudProvider ? { cloudProvider } : {}), ...(cloudTerms.length ? { cloudTerms } : {}), ...(cap !== undefined ? { cloudCapUsd: cap } : {}), ...(engine ? { engine } : {}), mainAction: action(values.mainAction), enterKey: action(values.enterKey), moreModels: values.moreModels === true, usagePeriod, ...(rate !== undefined ? { cloudRateUsdPerHour: rate } : {}) };
}

export { megabytes };

/** What the plugin page and dictation_usage show: the summary, the provider and the rate it used (null: none known). */
export type UsageView = Omit<UsageSummary, "rate"> & { provider: string; rate: { usdPerHour: number; source: "published" | "user"; from?: string } | null };
