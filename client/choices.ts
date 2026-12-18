// Plain words and short lists for the model and language choices (Settings and the live bar). No React, so it's tested.
import type { CloudFallbackInfo, DictationSettings, ModelInfo, UsageInfo } from "../shared/contracts.ts";
import { plainError } from "./errors.ts";

/**
 * A recommended choice (benchmark-backed) and Detect first, then Hebrew and English, then the one in effect. The list
 * is the server's: only options with a verified capability ever reach here (`offeredChoices`).
 */
const PINNED = ["auto", "he", "en"];

export function languageOptions(model: ModelInfo | undefined, current: string | null, all = false): ModelInfo["choices"] {
  if (!model) return [];
  const first = (choice: ModelInfo["choices"][number]) => Boolean(choice.recommended) || PINNED.includes(choice.id);
  const rank = (choice: ModelInfo["choices"][number]) => (choice.recommended ? -1 : PINNED.indexOf(choice.id));
  const pinned = model.choices.filter(first).sort((a, b) => rank(a) - rank(b));
  const rest = model.choices.filter((choice) => !first(choice)).sort((a, b) => a.label.localeCompare(b.label));
  if (all) return [...pinned, ...rest];
  const extra = rest.find((choice) => choice.id === current);
  return extra ? [...pinned, extra] : pinned.length ? pinned : model.choices.slice(0, 3);
}

export const megabytes = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`);

/** The languages a model handles, in a few words. */
export function languagesWords(model: ModelInfo): string {
  if (model.handles.length === 1) return `${model.choices[0]?.label ?? model.handles[0]} only`;
  if (model.handles.length > 6) return `${model.handles.length} languages`;
  return model.choices.filter((choice) => choice.id !== "auto").map((choice) => choice.label).join(", ") || `${model.handles.length} languages`;
}

/** A download's progress in words: "Downloading · 230 of 564 MB", "Checking the file…", "Unpacking…". */
export function downloadWords(download: NonNullable<ModelInfo["download"]>): string {
  switch (download.state) {
    case "downloading": return download.received > 0 ? `Downloading · ${megabytes(download.received)} of ${megabytes(download.total)}` : `Downloading · ${megabytes(download.total)}`;
    case "verifying": return "Checking the file…";
    case "unpacking": return "Unpacking…";
    case "failed": return download.error ?? "The download stopped.";
    default: return "Downloaded";
  }
}

export const downloadFraction = (download: NonNullable<ModelInfo["download"]>) =>
  download.state === "downloading" ? Math.min(1, download.received / Math.max(1, download.total)) : download.state === "failed" ? 0 : 1;

/** The model in effect's entry. */
export function effectiveModel(settings: DictationSettings | undefined): ModelInfo | undefined {
  return settings?.models.find((model) => model.id === settings.effective.model);
}

/** The recommended choice the person hasn't picked, in words: "<choice> is recommended (72 MB more)." Only a choice with benchmark data is ever recommended. */
export function recommendWords(model: ModelInfo | undefined, current: string | null, helperBytes?: number): string | null {
  const choice = model?.choices.find((item) => item.recommended && item.id !== current);
  if (!choice) return null;
  const size = choice.needs && helperBytes ? ` (${megabytes(helperBytes)} more)` : "";
  return `${choice.label} is recommended${size}.`;
}

/** The Language row's hint, one short sentence: what runs, what's wrong, the recommendation, or how to pick. */
export function languageHint(data: DictationSettings, model: ModelInfo | undefined, helperBytes?: number): string | undefined {
  if (data.effective.helper) return `${data.effective.label} hears both; the Hebrew parts go through ${data.effective.helper} too.`;
  if (data.effective.mismatch) return data.effective.mismatch;
  const recommend = recommendWords(model, data.effective.language, helperBytes);
  if (recommend) return recommend;
  if (!model) return undefined;
  return model.choices.length > 2 ? "Name the language you speak, or pick Detect." : `${model.label} understands ${languagesWords(model).replace(/ only$/, "")} only.`;
}

/**
 * Settings' model list: up front the models you can use now or are about to (the one in use or picked, any on disk or
 * downloading, and a second model a language choice of the model in use needs); the rest folds under "More models".
 */
export function splitModels(data: DictationSettings): { front: ModelInfo[]; more: ModelInfo[] } {
  const model = effectiveModel(data);
  const keep = new Set<string>([data.model, data.effective.model, ...(model?.choices.map((choice) => choice.needs) ?? [])].filter((id): id is string => Boolean(id)));
  const front: ModelInfo[] = [];
  const more: ModelInfo[] = [];
  for (const item of data.models) (keep.has(item.id) || item.files !== "none" || item.download ? front : more).push(item);
  return { front, more };
}

/** Any download in flight, so the screen refreshes often only then. */
export function downloading(settings: DictationSettings | undefined): boolean {
  return Boolean(settings?.models.some((model) => model.download && model.download.state !== "failed"));
}

/**
 * Settings' "Transcribe on" row (#7's setting, per host): null hides it where there's no choice to make: on a phone or
 * in a browser (no desktop app, so the host always does it) and when the host is this computer. The words name the
 * computer ("This Mac") and the host by its Paseo label, never "host".
 */
export function transcribeOnRow(input: { desktopPlatform: string | null; hostIsThisDevice: boolean; hostLabel: string; installed: boolean }): {
  options: { label: string; value: "auto" | "this-device" | "host" }[];
  hint: (value: "auto" | "this-device" | "host") => string;
} | null {
  if (!input.desktopPlatform || input.hostIsThisDevice) return null;
  const name = input.desktopPlatform === "darwin" ? "this Mac" : input.desktopPlatform === "win32" ? "this PC" : "this computer";
  const title = name.charAt(0).toUpperCase() + name.slice(1);
  const missing = input.installed ? "" : ` Dictation isn't installed in ${name === "this Mac" ? "your Mac" : name}'s Paseo yet.`;
  return {
    options: [{ label: "Auto", value: "auto" }, { label: title, value: "this-device" }, { label: input.hostLabel, value: "host" }],
    hint: (value) => value === "host"
      ? `Always on ${input.hostLabel}, also when you dictate from ${name}.`
      : value === "this-device"
        ? `On ${name}. When it can't, ${input.hostLabel} does it and the live bar says why.${missing}`
        : `${title} when its Dictation has a model ready, otherwise ${input.hostLabel}.${missing}`,
  };
}

/**
 * The engine words Settings and the live bar's menu both use, so they always match. A cloud provider shows by its own
 * label (from settings.cloud), never a generic word.
 */
export const ENGINE_WORDS = { auto: "Auto", local: "Local engine", detects: "detects it" } as const;

/** A model's name without its parenthesis, for the bar's button: "Whisper Tiny (English)" → "Whisper Tiny". */
const shortName = (label: string) => label.replace(/\s*\(.*\)\s*$/, "");

/**
 * What Auto runs right now: the engine in effect while nothing is picked, and the languages it offers. The one place
 * the menu asks; the cloud engine (when keyed and the default) answers here too.
 */
export function autoEngine(settings: DictationSettings | undefined): { label: string; choices: ModelInfo["choices"] } | null {
  if (!settings || settings.model !== null) return null;
  const model = effectiveModel(settings);
  // A keyed cloud provider is the default (a saved key is the opt-in), except at the monthly cap (AGENTS.md "The cloud engine").
  const cloud = settings.cloud;
  const provider = cloud?.hasKey && cloud.isDefault && !capReached(settings) ? cloud.providers.find((item) => item.id === cloud.provider) : undefined;
  if (provider) return { label: provider.label, choices: providerChoices(provider.languages, model?.choices ?? []) };
  return model ? { label: model.label, choices: model.choices } : null;
}

/** The monthly cap is reached: the cloud engine is skipped until next month (the server's capWords), so Auto names the local one. */
export function capReached(settings: DictationSettings | undefined): boolean {
  const cap = settings?.cloud?.cap;
  return Boolean(cap && cap.spentUsd >= cap.usd);
}

/** A cloud provider's languages as menu choices: Detect, then each code, named like the local model names it. */
function providerChoices(languages: string[], local: ModelInfo["choices"]): ModelInfo["choices"] {
  const name = (id: string) => local.find((choice) => choice.id === id)?.label ?? id;
  return [{ id: "auto", label: name("auto") === "auto" ? "Detect" : name("auto") }, ...languages.filter((id) => id !== "auto").map((id) => ({ id, label: name(id) }))];
}

/** The engines the menu offers: the ones that can run now (on disk, not mid-download). The rest live in Settings. */
export function menuEngines(settings: DictationSettings): ModelInfo[] {
  return settings.models.filter((model) => model.files !== "none" && !(model.download && model.download.state !== "done"));
}

/** Whether a language choice can run now: one that needs a second model only once that model is on disk. */
const runnable = (settings: DictationSettings, choice: ModelInfo["choices"][number]) =>
  !choice.needs || settings.models.some((model) => model.id === choice.needs && model.files !== "none");

/**
 * The engine and language transcribing: the server's `effective.now` (the decision the recording takes), or the local
 * model while it stands in for the cloud (`fallback`). Every bar word about the engine comes from here, never from
 * the stored pick: a pick can say one engine while another runs (12-16, AGENTS.md "The bar names the engine that
 * transcribes").
 */
export function barEngine(settings: DictationSettings, fallback?: EngineFallback | null): NonNullable<DictationSettings["effective"]["now"]> {
  const e = settings.effective;
  const local = { via: "local" as const, label: e.label, language: e.language, languageLabel: e.languageLabel };
  return fallback ? local : e.now ?? local;
}

/** The engine row the menu checks: Auto while the cloud runs (it's Auto's "now"), else the pick or Auto. */
export function checkedEngine(settings: DictationSettings): string {
  return barEngine(settings).via === "cloud" || settings.model === null ? "auto" : settings.model;
}

/** The languages the menu offers: the engine transcribing's verified choices, that can run now. */
export function menuLanguages(settings: DictationSettings): ModelInfo["choices"] {
  const now = barEngine(settings);
  const provider = now.via === "cloud" ? settings.cloud?.providers.find((item) => item.id === settings.cloud?.provider) : undefined;
  const choices = provider ? providerChoices(provider.languages, effectiveModel(settings)?.choices ?? []) : autoEngine(settings)?.choices;
  const model = choices ? { ...effectiveModel(settings)!, choices } : effectiveModel(settings);
  return languageOptions(model, now.language).filter((choice) => runnable(settings, choice));
}

/** The menu button's words: Auto until something is picked, then the transcribing engine's short name and/or the language. */
export function menuWords(settings: DictationSettings | undefined, fallback?: EngineFallback | null): string {
  if (!settings) return ENGINE_WORDS.auto;
  const now = barEngine(settings, fallback);
  const engine = (settings.model !== null || fallback) && now.label ? shortName(now.label) : null;
  const language = settings.language && settings.language !== "auto" && now.language && now.language !== "auto" ? now.languageLabel : null;
  return [engine, language].filter(Boolean).join(" · ") || ENGINE_WORDS.auto;
}

/** The button's accessible label: the engine transcribing and its language, even while it shows Auto. */
export function menuLabel(settings: DictationSettings | undefined, fallback?: EngineFallback | null): string {
  const now = settings ? barEngine(settings, fallback) : null;
  if (!settings || !now?.label) return `Engine and language: ${ENGINE_WORDS.auto}`;
  const name = now.label;
  const engine = settings.model === null && !fallback ? `${ENGINE_WORDS.auto}, now ${name}` : name;
  const language = !now.language || now.language === "auto" ? ENGINE_WORDS.detects : now.languageLabel ?? now.language;
  return `Engine and language: ${engine}; language: ${language}`;
}

/**
 * The change one engine pick makes: the engine, and the language too when the new engine doesn't handle the one in
 * use (its own first choice, so there's never a mismatch to warn about). "auto" lets the plugin choose.
 */
export function pickEngine(settings: DictationSettings, id: string): { model: string; languages?: string[] } {
  if (id === "auto") return { model: "auto" };
  const model = settings.models.find((item) => item.id === id);
  const current = settings.effective.language;
  if (!model || model.choices.some((choice) => choice.id === current)) return { model: id };
  const first = model.choices.find((choice) => choice.id === "auto") ?? model.choices[0];
  return first ? { model: id, languages: first.id === "auto" ? [] : first.id.split("+") } : { model: id };
}

/** Why a recording left its preferred engine for the local one (data from the server; the words are built here). */
export type EngineFallback = CloudFallbackInfo;

/**
 * The bar's one line while the local engine stands in: plain words, never wrapping. `host` is null when it runs on
 * this device; `short` for phones and two-line bars; `done` once the text is in.
 */
export function fallbackWords(fallback: EngineFallback, where: { local: string; host: string | null; short?: boolean; done?: boolean }): string {
  const at = fallback.localFromMs !== undefined ? clockWords(fallback.localFromMs) : null;
  const local = where.host ? `${where.local} on ${where.host}` : where.local;
  if (where.done) return at ? `From ${at} on, ${local} transcribed this` : `${local} transcribed this (${fallback.reason === "cap" ? "monthly cap reached" : fallback.reason === "empty" ? `${fallback.provider} heard no words` : `${fallback.provider} didn't answer`})`;
  if (where.short) {
    const short = shortName(where.local);
    if (fallback.reason === "cap") return `Cap reached; ${short} now`;
    // One phone line holds about 33 characters (NOTE_MAX): "didn't answer" pushed "now" off a 390 px phone.
    return `${fallback.provider} ${fallback.reason === "dropped" ? "dropped" : fallback.reason === "empty" ? "silent" : "down"}; ${short} now`;
  }
  if (fallback.reason === "cap") return `Monthly cap reached, so ${local} is transcribing`;
  const why = fallback.reason === "dropped" ? `dropped${at ? ` at ${at}` : ""}` : fallback.reason === "empty" ? "heard no words" : "didn't answer";
  return `${fallback.provider} ${why}, so ${local} is finishing this`;
}

const clockWords = (ms: number) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

/**
 * The provider the cloud key row is for, or null for no row at all. Built from the registered providers: with none,
 * settings carry no `cloud` and nothing about a cloud shows (AGENTS.md "The cloud engine").
 */
export function cloudKeyProvider(settings: DictationSettings | undefined): { id: string; label: string } | null {
  const cloud = settings?.cloud;
  if (!cloud?.providers.length) return null;
  return cloud.providers.find((item) => item.id === cloud.provider) ?? cloud.providers[0]!;
}

/** Dollars for people: "$1.65", "under $0.01", "$0.00". */
export const dollarWords = (usd: number) => (usd > 0 && usd < 0.005 ? "under $0.01" : `$${usd.toFixed(2)}`);
/** Audio time: "45 min", "13.8 h". */
export const hoursWords = (seconds: number) => (seconds >= 3600 ? `${(seconds / 3600).toFixed(1)} h` : `${Math.round(seconds / 60)} min`);

/** The cost page's words (client/usage.tsx): the total, each bar's line, the ends of the axis. Dates are UTC, like the buckets. */
export function usageWords(usage: UsageInfo) {
  const day = (iso: string) => new Date(iso).toLocaleDateString("en", { month: "short", day: "numeric", timeZone: "UTC" });
  const month = (iso: string) => new Date(iso).toLocaleDateString("en", { month: "long", year: "numeric", timeZone: "UTC" });
  const name = (iso: string, at: number) => {
    const current = at === usage.buckets.length - 1;
    if (usage.period === "day") return current ? "Today" : day(iso);
    if (usage.period === "week") return current ? "This week" : `Week of ${day(iso)}`;
    return current ? "This month" : month(iso);
  };
  const bucket = (at: number) => {
    const item = usage.buckets[at];
    return item ? `${name(item.start, at)}: ${dollarWords(item.usd)} · ${hoursWords(item.seconds)}` : "";
  };
  const unit = { day: "day", week: "week", month: "month" }[usage.period];
  return {
    total: dollarWords(usage.total.usd),
    totalDetail: `${hoursWords(usage.total.seconds)} of audio${usage.estimate ? " · estimate" : ""}`,
    bucket,
    first: usage.buckets[0] ? name(usage.buckets[0].start, 0) : "",
    last: usage.buckets.length ? name(usage.buckets.at(-1)!.start, usage.buckets.length - 1) : "",
    chartLabel: `Cost per ${unit}, the last ${usage.buckets.length}. ${bucket(usage.buckets.length - 1)}.`,
  };
}

/** A language code's name for people ("pt" → "Portuguese"); the code when the device doesn't know it. */
export function languageWord(code: string): string {
  try { return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code; } catch { return code; }
}

/** One row of the bar's Language menu: what it shows, whether it's the one in effect, and the one list it sets. */
export interface LanguageRow { key: string; label: string; detail?: string; checked: boolean; patch: { languages: string[] } }

/**
 * The bar's Language rows, on the same model as Settings (one list): the person's list itself while it holds two or
 * more (or the last such list, after a single pick, so one tap restores it), Auto (Detect any language, the empty list), then single languages (the engine's verified choices and the
 * list's own). Each row sets the list. With no list (Paseo's language setting) the check follows the language in effect.
 */
export function menuLanguageRows(settings: DictationSettings): LanguageRow[] {
  const list = settings.languages;
  const now = barEngine(settings).language;
  const same = (codes: string[]) => list === null
    ? (codes.length === 0 ? !now || now === "auto" : codes.join("+") === now)
    : codes.join("+") === list.join("+");
  const rows: LanguageRow[] = [];
  const add = (codes: string[], label: string, detail?: string) => {
    const key = codes.join("+") || "auto";
    if (!rows.some((row) => row.key === key)) rows.push({ key, label, ...(detail ? { detail } : {}), checked: same(codes), patch: { languages: codes } });
  };
  // The list itself while it has two or more; after a single pick (or Auto) the last such list stays first, one tap away.
  const kept = list && list.length >= 2 ? list : settings.recentLanguages;
  if (kept && kept.length >= 2) add(kept, kept.map(languageWord).join(", "), "detects which");
  for (const choice of menuLanguages(settings)) {
    if (choice.id === "auto") add([], ENGINE_WORDS.auto, ENGINE_WORDS.detects);
    else add(choice.id.split("+"), choice.label);
  }
  for (const code of list ?? []) add([code], languageWord(code));
  return rows;
}

/** The words under Settings' Languages: what the one list means right now, or why the model can't follow it. */
export function languagesHint(data: DictationSettings, model: ModelInfo | undefined, helperBytes?: number): string {
  if (data.effective.mismatch || data.effective.helper) return languageHint(data, model, helperBytes)!;
  const list = data.languages;
  if (list === null) return `Paseo's language setting: ${data.effective.languageLabel ?? "Detect"}. List the languages you speak to choose here.`;
  if (!list.length) return "Detects any language. List the ones you speak, separated by commas, and it never picks another.";
  if (list.length === 1) return `Always ${languageWord(list[0]!)}. Add more, separated by commas, to detect among them.`;
  return "Detects which of these you speak and never picks another.";
}

type LanguagePatch = { languages?: string[] | null };
const errorLine = plainError;

/**
 * Settings' Save for Languages: what was typed (names or codes, separated by commas); empty saves Detect any language.
 * The service's words come back for the inline error (a name it doesn't know); null when saved. Nothing typed is
 * dropped on the way.
 */
export async function saveLanguages(value: string, change: (patch: LanguagePatch) => Promise<unknown>): Promise<string | null> {
  const languages = value.split(/[,\n]/).map((item) => item.trim()).filter(Boolean);
  try { await change({ languages }); return null; } catch (error) { return errorLine(error); }
}
