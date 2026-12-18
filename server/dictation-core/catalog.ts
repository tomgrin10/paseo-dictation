// The models this plugin can run, as data: a new entry drops in here and shows up in Settings, the live bar and the
// agent tools with no other change. A model is one or more files plus the languages it handles.
//
// Entries from Paseo's own sherpa catalog (packages/server/.../sherpa/model-catalog.ts) keep Paseo's folder names,
// sizes and checksums, so files Paseo already downloaded are used where they are (`paseo: true`).

/** How sherpa-onnx runs the files. `online_transducer` is a streaming zipformer, fed one part at a time. */
export type EngineFamily = "whisper" | "nemo_transducer" | "transducer" | "online_transducer" | "sense_voice" | "dolphin" | "nemo_ctc";

/** The file names each family needs, by role. */
export const FAMILY_FILES: Record<EngineFamily, readonly string[]> = {
  whisper: ["encoder", "decoder", "tokens"],
  nemo_transducer: ["encoder", "decoder", "joiner", "tokens"],
  transducer: ["encoder", "decoder", "joiner", "tokens"],
  online_transducer: ["encoder", "decoder", "joiner", "tokens"],
  sense_voice: ["model", "tokens"],
  dolphin: ["model", "tokens"],
  nemo_ctc: ["model", "tokens"],
};

/** One language choice a model offers. */
export interface LanguageChoice {
  /** Stable across models: "auto", an ISO 639-1 code like "he", or a mix like "he+en". */
  id: string;
  /** What the engine is told: Whisper's or SenseVoice's language code, or "" to detect. */
  code: string;
  /** The languages this choice understands. */
  covers: string[];
  /**
   * A second model this choice runs beside the main one, and when it re-decodes a part. "non-latin": the main model
   * decodes first; a part whose text isn't Latin script is decoded again by the helper (Hebrew + English, 12-15
   * benchmark). The helper is an ordinary catalog entry, downloaded on the first pick of this choice.
   */
  helper?: { model: string; route: "non-latin" };
  /** Benchmark-backed: the choice Settings offers first, marked as recommended. */
  recommended?: boolean;
  /** A mix's mixed-language check results. A mix is offered only when they pass (`passesMixedCheck`). */
  checks?: MixedCheck[];
}

/**
 * One mixed-language check of a mix: clips that switch language, scored after lowercasing and removing punctuation and
 * niqqud. "mid-sentence": the second language's words inside a sentence of the first; "joined": one sentence in each,
 * back to back in one recording.
 */
export interface MixedCheck {
  set: "mid-sentence" | "joined";
  clips: number;
  /** Word error rate, %. */
  wer: number;
  /** The second language's words kept, %. */
  kept: number;
  source: string;
}

/** What a mix must reach on every set, or it isn't offered (12-16: "why is there an English+Hebrew option at all"). */
export const MIXED_PASS = { maxWer: 25, minKept: 90, sets: ["mid-sentence", "joined"] as const };

export function passesMixedCheck(checks: MixedCheck[] | undefined): boolean {
  return MIXED_PASS.sets.every((set) => {
    const check = checks?.find((item) => item.set === set);
    return Boolean(check && check.wer <= MIXED_PASS.maxWer && check.kept >= MIXED_PASS.minKept);
  });
}

/** A mix names more than one language ("he+en"); Detect is one language per part, picked by the model. */
const isMix = (choice: LanguageChoice) => choice.id.includes("+");

/** The choices Settings, the bar, the tools and the engine may use: every one but a mix without a passing check. */
export function offeredChoices(entry: CatalogEntry): LanguageChoice[] {
  return entry.choices.filter((choice) => !isMix(choice) || passesMixedCheck(choice.checks));
}

/** Where a model's files come from: one release archive (extracted), or files fetched one by one. */
export type ModelSource =
  | { archive: { url: string; bytes: number; sha256: string } }
  | { files: Array<{ name: string; url: string; bytes: number; sha256: string }> };

export interface CatalogEntry {
  id: string;
  label: string;
  /** One plain line for Settings. */
  description: string;
  family: EngineFamily;
  /** Role → file name inside `folder`. */
  files: Record<string, string>;
  /** The folder the files live in, under Paseo's models folder or this plugin's. */
  folder: string;
  /** ISO 639-1 codes the model transcribes. */
  handles: string[];
  /** The language choices that work for this model, in menu order. */
  choices: LanguageChoice[];
  /** The choice used when the person picked none. Set only from benchmark data (AGENTS.md). */
  defaultChoice?: string;
  /** Download size, shown before a download starts. */
  bytes: number;
  source: ModelSource;
  /** In Paseo's own catalog: files Paseo downloaded are used in place, never downloaded twice. */
  paseo?: boolean;
  /** Who made it and under which license, shown with the model wherever it's offered. */
  credit?: { name: string; license: string; url: string };
}

const SHERPA_RELEASES = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models";
function release(folder: string, bytes: number, sha256: string): Pick<CatalogEntry, "folder" | "bytes" | "source"> {
  return { folder, bytes, source: { archive: { url: `${SHERPA_RELEASES}/${folder}.tar.bz2`, bytes, sha256 } } };
}
const whisperFiles = (size: string) => ({ encoder: `${size}-encoder.int8.onnx`, decoder: `${size}-decoder.int8.onnx`, tokens: `${size}-tokens.txt` });
const PARAKEET_FILES = { encoder: "encoder.int8.onnx", decoder: "decoder.int8.onnx", joiner: "joiner.int8.onnx", tokens: "tokens.txt" };

/** The 99 languages multilingual Whisper transcribes (Paseo's list). */
export const WHISPER_LANGUAGES = [
  "en", "zh", "de", "es", "ru", "ko", "fr", "ja", "pt", "tr", "pl", "ca", "nl", "ar", "sv", "it", "id", "hi", "fi", "vi", "he",
  "uk", "el", "ms", "cs", "ro", "da", "hu", "ta", "no", "th", "ur", "hr", "bg", "lt", "la", "mi", "ml", "cy", "sk", "te", "fa",
  "lv", "bn", "sr", "az", "sl", "kn", "et", "mk", "br", "eu", "is", "hy", "ne", "mn", "bs", "kk", "sq", "sw", "gl", "mr", "pa",
  "si", "km", "sn", "yo", "so", "af", "oc", "ka", "be", "tg", "sd", "gu", "am", "yi", "lo", "uz", "fo", "ht", "ps", "tk", "nn",
  "mt", "sa", "lb", "my", "bo", "tl", "mg", "as", "tt", "haw", "ln", "ha", "ba", "jv", "su",
];
const PARAKEET_V3_LANGUAGES = ["bg", "hr", "cs", "da", "nl", "en", "et", "fi", "fr", "de", "el", "hu", "it", "lv", "lt", "mt", "pl", "pt", "ro", "sk", "sl", "es", "sv", "ru", "uk"];

/**
 * Whisper takes one forced language code, or detects the language of each part on its own (among all 99). It can't
 * be told "one of these two": several languages means detect.
 */
function whisperChoices(languages: string[]): LanguageChoice[] {
  return [{ id: "auto", code: "", covers: languages }, ...WHISPER_MIXES, ...languages.map((code) => ({ id: code, code, covers: [code] }))];
}

/**
 * Hebrew + English: Whisper decodes each part, and a part whose text isn't Latin script is decoded again by ivrit.ai's
 * Hebrew model (the routing lives in the engine). It made Hebrew better (WER 34.8% → 21.0%) but failed the mixed check
 * (12-15 benchmark, results/cs-* and acc-*): English words inside a Hebrew sentence were nearly all lost, and so were
 * half of a whole English sentence after a Hebrew one. So it isn't offered.
 */
export const HEBREW_ENGLISH: LanguageChoice = {
  id: "he+en", code: "", covers: ["he", "en"], helper: { model: "ivrit-zipformer-he", route: "non-latin" },
  checks: [
    { set: "mid-sentence", clips: 30, wer: 63.1, kept: 3, source: "12-15 benchmark, synthetic Hebrew sentences with English terms" },
    { set: "joined", clips: 60, wer: 56.5, kept: 53.7, source: "12-15 benchmark, FLEURS he + en clips 0.35 s apart" },
  ],
};
/** Whisper's mixes, offered only where their checks pass (`offeredChoices`). */
const WHISPER_MIXES: LanguageChoice[] = [HEBREW_ENGLISH];
const IVRIT = "https://huggingface.co/ivrit-ai/zipformer2-66m-streaming-he/resolve/ee769a2a13b887f91572eec349458bfb0fe79e7a/sherpa-onnx";
/** A model that detects among its languages and can't be told which one. */
const detects = (languages: string[]): LanguageChoice[] => [{ id: "auto", code: "", covers: languages }];
/** A one-language model. */
const only = (code: string): LanguageChoice[] => [{ id: code, code: "", covers: [code] }];

export const CATALOG: CatalogEntry[] = [
  {
    id: "whisper-turbo", label: "Whisper Turbo", family: "whisper", files: whisperFiles("turbo"), paseo: true,
    description: "Whisper's most accurate model. Slower on a CPU.",
    handles: [...WHISPER_LANGUAGES, "yue"], choices: whisperChoices(WHISPER_LANGUAGES),
    ...release("sherpa-onnx-whisper-turbo", 563_790_207, "b11acbbcd660b44a8e0df33724feb5aaa709cf65668f2823d59f656312544f22"),
  },
  {
    id: "whisper-base", label: "Whisper Base", family: "whisper", files: whisperFiles("base"), paseo: true,
    description: "Compact Whisper. Fast, less accurate.",
    handles: WHISPER_LANGUAGES, choices: whisperChoices(WHISPER_LANGUAGES),
    ...release("sherpa-onnx-whisper-base", 207_557_382, "911b2083efd7c0dca2ac3b358b75222660dc09fb716d64fbfc417ba6c99ff3de"),
  },
  {
    id: "whisper-tiny-en", label: "Whisper Tiny (English)", family: "whisper", files: whisperFiles("tiny.en"), paseo: true,
    description: "Small English Whisper. Quick to download.",
    handles: ["en"], choices: only("en"),
    ...release("sherpa-onnx-whisper-tiny.en", 118_071_777, "2bd6cf965c8bb3e068ef9fa2191387ee63a9dfa2a4e37582a8109641c20005dd"),
  },
  {
    id: "parakeet-tdt-0.6b-v2-int8", label: "Parakeet v2", family: "nemo_transducer", files: PARAKEET_FILES, paseo: true,
    description: "Accurate English that runs well on a laptop CPU.",
    handles: ["en"], choices: only("en"),
    ...release("sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8", 482_440_461, "6fc4426b54aa549a0019b8a75b8dea59164e71790a37ac56a045ad57f915f714"),
  },
  {
    id: "parakeet-tdt-0.6b-v3-int8", label: "Parakeet v3", family: "nemo_transducer", files: PARAKEET_FILES, paseo: true,
    description: "25 European languages, detecting which one you speak.",
    handles: PARAKEET_V3_LANGUAGES, choices: detects(PARAKEET_V3_LANGUAGES),
    ...release("sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8", 487_211_443, "1495e91b59d7fc53ddca91f3431758ec99f8fa253fdb0e1e851be0f72b14b0f9"),
  },
  {
    id: "parakeet-tdt-110m-en-int8", label: "Parakeet Small", family: "nemo_transducer", files: PARAKEET_FILES, paseo: true,
    description: "Small, fast English with punctuation.",
    handles: ["en"], choices: only("en"),
    ...release("sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8", 108_035_095, "f628312e9fdf8686374cb01a69425c41732529d540860311f16f37cbc32cfe9b"),
  },
  {
    id: "sense-voice-int8", label: "SenseVoice", family: "sense_voice", files: { model: "model.int8.onnx", tokens: "tokens.txt" }, paseo: true,
    description: "Fast, and works out which of its languages you speak.",
    handles: ["zh", "yue", "en", "ja", "ko"],
    choices: [{ id: "auto", code: "auto", covers: ["zh", "yue", "en", "ja", "ko"] }, ...["zh", "yue", "en", "ja", "ko"].map((code) => ({ id: code, code, covers: [code] }))],
    ...release("sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09", 165_783_878, "7305f7905bfcf77fa0b39388a313f3da35c68d971661a65475b56fb2162c8e63"),
  },
];

CATALOG.push({
  id: "ivrit-zipformer-he", label: "Hebrew (ivrit.ai)", family: "online_transducer",
  description: "Hebrew only. Small and fast, and more accurate on Hebrew than Whisper.",
  files: { encoder: "encoder.int8.onnx", decoder: "decoder.int8.onnx", joiner: "joiner.int8.onnx", tokens: "tokens.txt" },
  folder: "ivrit-zipformer2-66m-streaming-he", handles: ["he"], choices: only("he"), bytes: 72_316_960,
  source: { files: [
    { name: "encoder.int8.onnx", url: `${IVRIT}/encoder.int8.onnx`, bytes: 70_478_964, sha256: "6c6febcb74a09435315a1d872a6539f6e7fc2c333533f14c74edc0e85c49ffcd" },
    { name: "decoder.int8.onnx", url: `${IVRIT}/decoder.int8.onnx`, bytes: 1_049_105, sha256: "feb03e7c8aa761593a9284a6fa1e91259be3702de75f630062256c1a59c5a906" },
    { name: "joiner.int8.onnx", url: `${IVRIT}/joiner.int8.onnx`, bytes: 771_805, sha256: "1d2c6d8e6dabc5eb52de52e95718e9bdfbffbfe7ead3808fb5ffd74e83bd9cae" },
    { name: "tokens.txt", url: `${IVRIT}/tokens.txt`, bytes: 17_086, sha256: "e4ebb5e72a6aeef47437a55fa2308ebbedb7c51c557de7a89bf965c23ea9af4a" },
  ] },
  credit: { name: "ivrit.ai", license: "CC BY 4.0", url: "https://huggingface.co/ivrit-ai/zipformer2-66m-streaming-he" },
});

/** The model a choice needs beside the main one (a mix with a `helper`). */
export function helperOf(choice: LanguageChoice | undefined, catalog: CatalogEntry[] = CATALOG): CatalogEntry | undefined {
  return choice?.helper ? catalogEntry(choice.helper.model, catalog) : undefined;
}

export function catalogEntry(id: string, catalog: CatalogEntry[] = CATALOG): CatalogEntry | undefined {
  return catalog.find((entry) => entry.id === id);
}

/** A choice's name for people: "Hebrew", "Hebrew + English", or "Detect" for auto. */
export function choiceLabel(id: string): string {
  if (id === "auto") return "Detect";
  return id.split("+").map(languageName).join(" + ");
}

let names: Intl.DisplayNames | null | undefined;
export function languageName(code: string): string {
  if (names === undefined) {
    try { names = new Intl.DisplayNames(["en"], { type: "language" }); } catch { names = null; }
  }
  try { return names?.of(code) ?? code; } catch { return code; }
}

/** At most this many languages in the person's list. */
export const MAX_LANGUAGES = 20;

/**
 * The person's allowed languages from codes or English names ("pt", "Dutch"), in their order, without repeats. Any
 * language with a code works, not only the ones a local model lists (a cloud engine may know more). `unknown` holds
 * what wasn't a language.
 */
export function parseLanguages(input: readonly string[], catalog: CatalogEntry[] = CATALOG): { codes: string[]; unknown: string[] } {
  const known = [...new Set(catalog.flatMap((entry) => entry.handles))];
  const codes: string[] = [];
  const unknown: string[] = [];
  for (const raw of input) {
    const item = raw.trim().toLowerCase();
    if (!item) continue;
    const code = /^[a-z]{2,3}$/.test(item) && languageName(item).toLowerCase() !== item ? item : known.find((candidate) => languageName(candidate).toLowerCase() === item);
    if (!code) unknown.push(raw.trim());
    else if (!codes.includes(code)) codes.push(code);
  }
  return { codes, unknown };
}

/** The list for people: "Portuguese, Dutch". */
export function languagesLabel(codes: readonly string[]): string {
  return codes.map(languageName).join(", ");
}

/** Whether a model understands every language in a choice ("auto" always fits). */
export function handlesChoice(entry: CatalogEntry, choice: string): boolean {
  if (choice === "auto") return true;
  if (choice.includes("+")) return offeredChoices(entry).some((item) => item.id === choice);
  return choice.split("+").every((code) => entry.handles.includes(code));
}
