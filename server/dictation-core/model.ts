// Which local model to run: Paseo's own dictation setting, and the files Paseo already downloaded.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { CATALOG, catalogEntry, choiceLabel, languagesLabel, offeredChoices, type CatalogEntry, type EngineFamily, type LanguageChoice } from "./catalog.ts";

export type { EngineFamily as ModelFamily } from "./catalog.ts";

export interface ModelSpec {
  id: string;
  label: string;
  family: EngineFamily;
  dir: string;
  files: Record<string, string>;
}

/** A model id's name for people ("whisper-turbo" → "Whisper Turbo"); the id itself when it isn't one this plugin knows. */
export function modelLabel(id: string): string {
  return catalogEntry(id)?.label ?? id;
}

/** When neither this plugin's choice nor Paseo's setting names a model, the first of these that's downloaded. */
const FALLBACK_ORDER = ["whisper-turbo", "parakeet-tdt-0.6b-v2-int8", "parakeet-tdt-0.6b-v3-int8", "whisper-base"];

const LANGUAGE_CODES: Record<string, string> = {
  english: "en", hebrew: "he", arabic: "ar", russian: "ru", spanish: "es", french: "fr", german: "de", italian: "it",
  portuguese: "pt", dutch: "nl", polish: "pl", ukrainian: "uk", turkish: "tr", japanese: "ja", korean: "ko", chinese: "zh",
  hindi: "hi", greek: "el", swedish: "sv", czech: "cs", romanian: "ro", hungarian: "hu", finnish: "fi", danish: "da",
  norwegian: "no", persian: "fa", thai: "th", vietnamese: "vi", indonesian: "id",
};

/** Paseo's language setting as Whisper wants it: one code, or "" to detect (more than one, or none). */
export function whisperLanguage(setting: string | undefined): string {
  const names = (setting ?? "").split(/[,;/]+/).map((part) => part.trim().toLowerCase()).filter(Boolean);
  if (names.length !== 1) return "";
  const name = names[0];
  if (LANGUAGE_CODES[name]) return LANGUAGE_CODES[name];
  return /^[a-z]{2,3}$/.test(name) ? name : "";
}

export function paseoHome(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.PASEO_HOME ?? "~/.paseo";
  return raw.startsWith("~") ? join(homedir(), raw.slice(1)) : raw;
}

/** This plugin's own choices (settings.json): each overrides Paseo's setting; absent follows it. */
export interface PluginChoice {
  model?: string;
  language?: string;
  /** The languages the person speaks (codes, their order). Non-empty: every part comes back in one of them. */
  languages?: string[];
  /** The last list of two or more, kept one tap away in the bar after a single pick. Never used to transcribe. */
  recentLanguages?: string[];
}

export interface ResolvedModel {
  spec: ModelSpec | null;
  /** What the engine is told: one language code, or "" to detect. */
  language: string;
  /** The language choice in effect ("auto", "he", ...), or null with no model. */
  choice: string | null;
  /** The person's languages this model handles, for the engine to stay within (empty: no limit). */
  allowed: string[];
  /** Where the model choice came from. */
  from: "plugin" | "paseo" | "fallback";
  /** Plain words when the chosen language isn't one the model handles (it runs with its own choice instead). */
  mismatch?: string;
  /** The choice's second model (Hebrew + English), when its files are here. */
  helper?: ModelSpec & { route: "non-latin" };
  /** The choice's second model isn't downloaded yet: the main model runs alone, detecting, until it is. */
  helperMissing?: string;
  /** Plain words for Settings and errors when there's no model to run. */
  problem?: string;
}

interface PaseoConfig {
  features?: { dictation?: { enabled?: boolean; stt?: { provider?: string; model?: string; language?: string } } };
  providers?: { local?: { modelsDir?: string } };
}

export function readPaseoConfig(home: string): PaseoConfig {
  try { return JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as PaseoConfig; } catch { return {}; }
}

/** Where a model's files are: Paseo's folder for models Paseo downloaded, else this plugin's. */
export interface ModelDirs {
  paseo: string;
  plugin: string;
}

export function modelDirs(home: string, env: NodeJS.ProcessEnv = process.env, config: PaseoConfig = readPaseoConfig(home)): ModelDirs {
  return {
    paseo: env.PASEO_LOCAL_MODELS_DIR ?? config.providers?.local?.modelsDir ?? join(home, "models", "local-speech"),
    plugin: join(home, "dictation", "models"),
  };
}

/** The folder holding all of a model's files, or null when it isn't downloaded. Paseo's copy wins. */
export function locate(entry: CatalogEntry, dirs: ModelDirs, exists: (path: string) => boolean = existsSync): { dir: string; owner: "paseo" | "plugin" } | null {
  const has = (root: string) => Object.values(entry.files).every((file) => exists(join(root, entry.folder, file)));
  if (entry.paseo && has(dirs.paseo)) return { dir: join(dirs.paseo, entry.folder), owner: "paseo" };
  if (has(dirs.plugin)) return { dir: join(dirs.plugin, entry.folder), owner: "plugin" };
  return null;
}

/**
 * The language choice for a model: the person's (when the model offers it), else the model's benchmark default, else
 * Paseo's language setting (when the model offers it), else detect, else the model's only language.
 */
export function pickChoice(entry: CatalogEntry, chosen: string | undefined, paseoLanguage: string | undefined): { choice: LanguageChoice; mismatch?: string } {
  const choices = offeredChoices(entry);
  const offered = (id: string | undefined) => (id ? choices.find((choice) => choice.id === id) : undefined);
  const own = offered(chosen);
  if (own) return { choice: own };
  // A mix that isn't offered (Hebrew + English, before 12-16) detects: forcing one of its languages garbles the other.
  const retiredMix = Boolean(chosen?.includes("+")) && entry.handles.length > 1 && chosen!.split("+").every((code) => entry.handles.includes(code));
  const fallback = (retiredMix ? offered("auto") : undefined) ?? offered(entry.defaultChoice) ?? offered(whisperLanguage(paseoLanguage) || undefined) ?? offered("auto") ?? choices[0];
  if (!chosen) return { choice: fallback };
  const mismatch = retiredMix
    ? `No local model handles ${choiceLabel(chosen)} in one recording; ${entry.label} uses ${choiceLabel(fallback.id)}.`
    : `${entry.label} doesn't handle ${choiceLabel(chosen)}; it uses ${choiceLabel(fallback.id)}.`;
  return { choice: fallback, mismatch };
}

/** Reads this plugin's choice, then Paseo's dictation setting (never writes it), and finds that model's files. */
export function resolveModel(input: {
  home: string;
  env?: NodeJS.ProcessEnv;
  config?: PaseoConfig;
  exists?: (path: string) => boolean;
  choice?: PluginChoice;
  catalog?: CatalogEntry[];
}): ResolvedModel {
  const env = input.env ?? process.env;
  const config = input.config ?? readPaseoConfig(input.home);
  const exists = input.exists ?? existsSync;
  const catalog = input.catalog ?? CATALOG;
  const stt = config.features?.dictation?.stt;
  const dirs = modelDirs(input.home, env, config);
  const paseoLanguage = env.PASEO_DICTATION_LANGUAGE ?? stt?.language;
  const none = (problem: string): ResolvedModel => ({ spec: null, language: "", choice: null, allowed: [], from: "fallback", problem });
  const use = (entry: CatalogEntry, dir: string, from: ResolvedModel["from"]): ResolvedModel => {
    const list = input.choice?.languages ?? [];
    // A list of two or more that a verified mix covers exactly runs as that mix (its helper too); a mix that failed its
    // check isn't offered, so its languages are simply detected within.
    const mix = list.length >= 2 ? offeredChoices(entry).find((item) => item.id.includes("+") && item.covers.length === list.length && list.every((code) => item.covers.includes(code))) : undefined;
    const chosen = mix?.id ?? input.choice?.language;
    // A forced language outside the person's list isn't used: the model detects within the list instead.
    const outside = list.length > 0 && Boolean(chosen) && chosen !== "auto" && !chosen!.includes("+") && !list.includes(chosen!);
    const picked = pickChoice(entry, outside ? "auto" : chosen, paseoLanguage);
    let choice = picked.choice;
    let mismatch = outside ? `${choiceLabel(chosen!)} isn't one of your languages; ${entry.label} picks among ${languagesLabel(list)}.` : picked.mismatch;
    const allowed = list.filter((code) => entry.handles.includes(code));
    if (list.length && !allowed.length) mismatch = `${entry.label} doesn't handle ${languagesLabel(list)}; pick a model that does.`;
    else if (list.length && !choice.code) {
      // Detecting: Whisper stays within the list (the engine), one language is forced, other models say they can't.
      const only = allowed.length === 1 ? offeredChoices(entry).find((item) => item.id === allowed[0]) : undefined;
      if (only) choice = only;
      else if (entry.family !== "whisper" && !entry.handles.every((code) => list.includes(code))) mismatch = `${entry.label} can't be limited to ${languagesLabel(list)}; it detects among its own languages.`;
    }
    const resolved: ResolvedModel = { spec: { id: entry.id, label: entry.label, family: entry.family, dir, files: entry.files }, language: choice.code, choice: choice.id, allowed: entry.family === "whisper" ? allowed : [], from, ...(mismatch ? { mismatch } : {}) };
    const helperEntry = choice.helper ? catalogEntry(choice.helper.model, catalog) : undefined;
    if (choice.helper && helperEntry) {
      const found = locate(helperEntry, dirs, exists);
      if (found) resolved.helper = { id: helperEntry.id, label: helperEntry.label, family: helperEntry.family, dir: found.dir, files: helperEntry.files, route: choice.helper.route };
      else resolved.helperMissing = helperEntry.id;
    } else if (choice.helper) resolved.helperMissing = choice.helper.model;
    return resolved;
  };

  const own = input.choice?.model ? catalogEntry(input.choice.model, catalog) : undefined;
  if (own) {
    const found = locate(own, dirs, exists);
    if (found) return use(own, found.dir, "plugin");
    return none(`${own.label} isn't downloaded yet. Download it in Settings → Dictation (${megabytes(own.bytes)}).`);
  }
  const configured = env.PASEO_DICTATION_LOCAL_STT_MODEL ?? (stt?.provider === undefined || stt.provider === "local" ? stt?.model : undefined);
  const paseoEntry = configured ? catalogEntry(configured, catalog) : undefined;
  if (paseoEntry) {
    const found = locate(paseoEntry, dirs, exists);
    if (found) return use(paseoEntry, found.dir, "paseo");
    return none(`${paseoEntry.label} isn't downloaded yet. Download it in Settings → Dictation, or in Paseo's Settings.`);
  }
  for (const id of FALLBACK_ORDER) {
    const entry = catalogEntry(id, catalog);
    const found = entry ? locate(entry, dirs, exists) : null;
    if (entry && found) return use(entry, found.dir, "fallback");
  }
  if (configured) return none(`Paseo's dictation model "${configured}" isn't one this plugin can run. Pick a model in Settings → Dictation.`);
  return none("No local speech model is downloaded. Pick one to download in Settings → Dictation.");
}

export function megabytes(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
}

/** Finds the sherpa-onnx-node that ships with Paseo, next to the plugin process that runs this code. */
export function findSherpa(input: { env?: NodeJS.ProcessEnv; entry?: string | undefined } = {}): string | null {
  const env = input.env ?? process.env;
  if (env.PASEO_DICTATION_SHERPA) return env.PASEO_DICTATION_SHERPA;
  const entry = input.entry ?? process.argv[1];
  if (!entry) return null;
  try { return createRequire(entry).resolve("sherpa-onnx-node"); } catch { return null; }
}
