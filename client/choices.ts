// Plain words and short lists for the model and language choices (Settings and the live bar). No React, so it's tested.
import type { DictationSettings, ModelInfo } from "../shared/contracts.ts";

/** Hebrew + English (the benchmark's pick) and Detect first, then Hebrew and English, then the one in effect. */
const PINNED = ["he+en", "auto", "he", "en"];

export function languageOptions(model: ModelInfo | undefined, current: string | null, all = false): ModelInfo["choices"] {
  if (!model) return [];
  const pinned = model.choices.filter((choice) => PINNED.includes(choice.id)).sort((a, b) => PINNED.indexOf(a.id) - PINNED.indexOf(b.id));
  const rest = model.choices.filter((choice) => !PINNED.includes(choice.id)).sort((a, b) => a.label.localeCompare(b.label));
  if (all) return [...pinned, ...rest];
  const extra = rest.find((choice) => choice.id === current);
  return extra ? [...pinned, extra] : pinned.length ? pinned : model.choices.slice(0, 3);
}

/** More choices than the short list shows. */
export function hasMoreLanguages(model: ModelInfo | undefined, current: string | null): boolean {
  return Boolean(model && model.choices.length > languageOptions(model, current).length);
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

/** The live bar's chip: the model in use and its language; on a phone, the language alone. */
export function chipWords(settings: DictationSettings | undefined, short = false): string | null {
  const e = settings?.effective;
  if (!e?.label) return null;
  if (short) return e.languageLabel ?? e.label;
  return e.languageLabel ? `${e.label} · ${e.languageLabel}` : e.label;
}

/** The model in effect's entry. */
export function effectiveModel(settings: DictationSettings | undefined): ModelInfo | undefined {
  return settings?.models.find((model) => model.id === settings.effective.model);
}

/** A choice's name in a menu: "Hebrew + English (recommended)". */
/** The recommended choice the person hasn't picked, in words: "Speak Hebrew and English? Hebrew + English is recommended (72 MB more)." */
export function recommendWords(model: ModelInfo | undefined, current: string | null, helperBytes?: number): string | null {
  const choice = model?.choices.find((item) => item.recommended && item.id !== current);
  if (!choice) return null;
  const size = choice.needs && helperBytes ? ` (${megabytes(helperBytes)} more)` : "";
  return `${choice.label} is recommended if you mix the two${size}.`;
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
