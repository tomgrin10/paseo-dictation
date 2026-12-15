// Which local model to run: Paseo's own dictation setting, and the files Paseo already downloaded.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

export type ModelFamily = "whisper" | "transducer" | "sense_voice";

export interface ModelSpec {
  id: string;
  label: string;
  family: ModelFamily;
  dir: string;
  files: Record<string, string>;
}

/** The subset of Paseo's sherpa catalog this plugin runs (packages/server/.../sherpa/model-catalog.ts). */
const CATALOG: Record<string, Omit<ModelSpec, "id" | "dir"> & { folder: string }> = {
  "whisper-turbo": { label: "Whisper Turbo", family: "whisper", folder: "sherpa-onnx-whisper-turbo", files: whisper("turbo") },
  "whisper-base": { label: "Whisper Base", family: "whisper", folder: "sherpa-onnx-whisper-base", files: whisper("base") },
  "whisper-tiny-en": { label: "Whisper Tiny (English)", family: "whisper", folder: "sherpa-onnx-whisper-tiny.en", files: whisper("tiny.en") },
  "parakeet-tdt-0.6b-v2-int8": { label: "Parakeet v2", family: "transducer", folder: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8", files: parakeet() },
  "parakeet-tdt-0.6b-v3-int8": { label: "Parakeet v3", family: "transducer", folder: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8", files: parakeet() },
  "parakeet-tdt-110m-en-int8": { label: "Parakeet Small", family: "transducer", folder: "sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8", files: parakeet() },
  "sense-voice-int8": { label: "SenseVoice", family: "sense_voice", folder: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09", files: { model: "model.int8.onnx", tokens: "tokens.txt" } },
};
/** A model id's name for people ("whisper-turbo" → "Whisper Turbo"); the id itself when it isn't one this plugin knows. */
export function modelLabel(id: string): string {
  return CATALOG[id]?.label ?? id;
}

/** When Paseo's setting names no local model, the first of these that's downloaded. */
const FALLBACK_ORDER = ["whisper-turbo", "parakeet-tdt-0.6b-v2-int8", "parakeet-tdt-0.6b-v3-int8", "whisper-base"];

function whisper(size: string) {
  return { encoder: `${size}-encoder.int8.onnx`, decoder: `${size}-decoder.int8.onnx`, tokens: `${size}-tokens.txt` };
}
function parakeet() {
  return { encoder: "encoder.int8.onnx", decoder: "decoder.int8.onnx", joiner: "joiner.int8.onnx", tokens: "tokens.txt" };
}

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

export interface ResolvedModel {
  spec: ModelSpec | null;
  language: string;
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

/** Reads Paseo's dictation setting (never writes it) and finds that model's files on disk. */
export function resolveModel(input: { home: string; env?: NodeJS.ProcessEnv; config?: PaseoConfig; exists?: (path: string) => boolean }): ResolvedModel {
  const env = input.env ?? process.env;
  const config = input.config ?? readPaseoConfig(input.home);
  const exists = input.exists ?? existsSync;
  const stt = config.features?.dictation?.stt;
  const modelsDir = env.PASEO_LOCAL_MODELS_DIR ?? config.providers?.local?.modelsDir ?? join(input.home, "models", "local-speech");
  const language = whisperLanguage(env.PASEO_DICTATION_LANGUAGE ?? stt?.language);
  const build = (id: string): ModelSpec => {
    const entry = CATALOG[id];
    return { id, label: entry.label, family: entry.family, dir: join(modelsDir, entry.folder), files: entry.files };
  };
  const downloaded = (spec: ModelSpec) => Object.values(spec.files).every((file) => exists(join(spec.dir, file)));
  const configured = env.PASEO_DICTATION_LOCAL_STT_MODEL ?? (stt?.provider === undefined || stt.provider === "local" ? stt?.model : undefined);
  if (configured && CATALOG[configured]) {
    const spec = build(configured);
    if (downloaded(spec)) return { spec, language };
    return { spec: null, language, problem: `${spec.label} isn't downloaded yet. Download it in Paseo's Settings, under Dictation.` };
  }
  for (const id of FALLBACK_ORDER) {
    const spec = build(id);
    if (downloaded(spec)) return { spec, language };
  }
  if (configured) return { spec: null, language, problem: `Paseo's dictation model "${configured}" isn't one this plugin can run. Pick Whisper or Parakeet in Paseo's Settings, under Dictation.` };
  return { spec: null, language, problem: "No local speech model is downloaded. Download one in Paseo's Settings, under Dictation." };
}

/** Finds the sherpa-onnx-node that ships with Paseo, next to the plugin process that runs this code. */
export function findSherpa(input: { env?: NodeJS.ProcessEnv; entry?: string | undefined } = {}): string | null {
  const env = input.env ?? process.env;
  if (env.PASEO_DICTATION_SHERPA) return env.PASEO_DICTATION_SHERPA;
  const entry = input.entry ?? process.argv[1];
  if (!entry) return null;
  try { return createRequire(entry).resolve("sherpa-onnx-node"); } catch { return null; }
}
