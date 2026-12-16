import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { chipWords, languageHint, recommendWords, splitModels, transcribeOnRow, downloadFraction, downloading, downloadWords, hasMoreLanguages, languageOptions, languagesWords } from "../client/choices.ts";
import type { DictationSettings, ModelInfo } from "../shared/contracts.ts";

// A made-up verified mix ("he+en" with a helper, recommended): the client shows whatever the server offers.
const whisper: ModelInfo = {
  id: "whisper-turbo", label: "Whisper Turbo", description: "", bytes: 563_790_207, handles: ["en", "he", "fr", "de", "es", "ru", "ar"], handlesChoice: true, files: "paseo",
  choices: [{ id: "auto", label: "Detect" }, { id: "he+en", label: "Hebrew + English", needs: "ivrit-zipformer-he", recommended: true }, { id: "en", label: "English" }, { id: "fr", label: "French" }, { id: "he", label: "Hebrew" }, { id: "ar", label: "Arabic" }],
};
const parakeet: ModelInfo = { id: "parakeet-tdt-0.6b-v2-int8", label: "Parakeet v2", description: "", bytes: 482_440_461, handles: ["en"], handlesChoice: false, files: "none", choices: [{ id: "en", label: "English" }] };
const settings = (language: string | null, mismatch?: string): DictationSettings => ({
  model: null, language, mainAction: "send", enterKey: "send", moreModels: false, models: [whisper, parakeet],
  effective: { model: "whisper-turbo", label: "Whisper Turbo", language: language ?? "auto", languageLabel: language === "he" ? "Hebrew" : "Detect", from: "paseo", ...(mismatch ? { mismatch } : {}) },
});

describe("model and language words", () => {
  test("the short language list: Hebrew + English, Detect, Hebrew, English, plus the one in use", () => {
    assert.deepEqual(languageOptions(whisper, "auto").map((choice) => choice.id), ["he+en", "auto", "he", "en"]);
    assert.deepEqual(languageOptions(whisper, "fr").map((choice) => choice.id), ["he+en", "auto", "he", "en", "fr"]);
    assert.deepEqual(languageOptions(whisper, null, true).map((choice) => choice.id), ["he+en", "auto", "he", "en", "ar", "fr"], "all: pinned first, then by name");
    assert.equal(languageOptions(whisper, null)[0].id, "he+en");
    assert.equal(recommendWords(whisper, null, 72_316_960), "Hebrew + English is recommended (72 MB more).");
    assert.equal(recommendWords(whisper, "he+en", 72_316_960), null);
    assert.equal(hasMoreLanguages(whisper, "auto"), true);
    assert.deepEqual(languageOptions(parakeet, "en").map((choice) => choice.id), ["en"]);
    assert.equal(hasMoreLanguages(parakeet, "en"), false);
  });

  test("languages a model handles, in a few words", () => {
    assert.equal(languagesWords(parakeet), "English only");
    assert.equal(languagesWords(whisper), "7 languages");
  });

  test("download progress in words, and its fill", () => {
    assert.equal(downloadWords({ state: "downloading", received: 230_000_000, total: 563_790_207 }), "Downloading · 230 MB of 564 MB");
    assert.equal(downloadWords({ state: "downloading", received: 0, total: 1_200_000_000 }), "Downloading · 1.2 GB");
    assert.equal(downloadWords({ state: "verifying", received: 1, total: 1 }), "Checking the file…");
    assert.equal(downloadWords({ state: "failed", received: 0, total: 1, error: "The download stopped early. Start it again to resume." }), "The download stopped early. Start it again to resume.");
    assert.equal(downloadFraction({ state: "downloading", received: 50, total: 200 }), 0.25);
    assert.equal(downloadFraction({ state: "unpacking", received: 200, total: 200 }), 1);
  });

  test("the bar's chip: model and language on a desktop, the language on a phone", () => {
    assert.equal(chipWords(settings("he")), "Whisper Turbo · Hebrew");
    assert.equal(chipWords(settings("he"), true), "Hebrew");
    assert.equal(chipWords(undefined), null);
  });

  test("the screen refreshes often only while a download runs", () => {
    assert.equal(downloading(settings(null)), false);
    const busy = settings(null);
    busy.models = [{ ...parakeet, download: { state: "downloading", received: 1, total: 2 } }];
    assert.equal(downloading(busy), true);
    busy.models = [{ ...parakeet, download: { state: "failed", received: 1, total: 2, error: "x" } }];
    assert.equal(downloading(busy), false);
  });
});

describe("the model list up front and under More models", () => {
  const ivrit: ModelInfo = { id: "ivrit-zipformer-he", label: "Hebrew (ivrit.ai)", description: "", bytes: 72_316_960, handles: ["he"], handlesChoice: true, files: "none", choices: [{ id: "he", label: "Hebrew" }] };
  const sense: ModelInfo = { id: "sense-voice", label: "SenseVoice", description: "", bytes: 166_000_000, handles: ["zh", "en"], handlesChoice: false, files: "none", choices: [{ id: "auto", label: "Detect" }] };
  const base: ModelInfo = { ...whisper, id: "whisper-base", label: "Whisper Base", files: "paseo" };
  const ids = (list: ModelInfo[]) => list.map((model) => model.id);

  test("up front: the model in use, models on disk, and the second model a language choice needs; the rest folds", () => {
    const data = { ...settings(null), models: [whisper, base, parakeet, sense, ivrit] };
    const { front, more } = splitModels(data);
    assert.deepEqual(ids(front), ["whisper-turbo", "whisper-base", "ivrit-zipformer-he"]);
    assert.deepEqual(ids(more), ["parakeet-tdt-0.6b-v2-int8", "sense-voice"]);
  });

  test("a picked model and one downloading stay up front even without files", () => {
    const data = { ...settings(null), model: "sense-voice", models: [whisper, { ...parakeet, download: { state: "downloading" as const, received: 1, total: 2 } }, sense] };
    assert.deepEqual(ids(splitModels(data).front), ["whisper-turbo", "parakeet-tdt-0.6b-v2-int8", "sense-voice"]);
    assert.deepEqual(ids(splitModels(data).more), []);
  });
});

describe("the language hint", () => {
  test("one short sentence: the recommendation, else how to pick", () => {
    assert.equal(languageHint(settings(null), whisper, 72_316_960), "Hebrew + English is recommended (72 MB more).");
    assert.equal(languageHint(settings("he+en"), whisper), "Name the language you speak, or pick Detect.");
    assert.equal(languageHint({ ...settings("he+en"), effective: { ...settings("he+en").effective, helper: "Hebrew (ivrit.ai)" } }, whisper), "Whisper Turbo hears both; the Hebrew parts go through Hebrew (ivrit.ai) too.");
    assert.equal(languageHint(settings("he", "Parakeet v2 doesn't handle Hebrew; it uses English."), parakeet), "Parakeet v2 doesn't handle Hebrew; it uses English.");
    assert.equal(languageHint(settings("en"), parakeet), "Parakeet v2 understands English only.");
    for (const value of [settings(null), settings("he+en")]) assert.doesNotMatch(languageHint(value, whisper) ?? "", /drop|translate/);
  });
});

describe("Transcribe on row", () => {
  test("hidden on phones and browsers, and when the host is this computer", () => {
    assert.equal(transcribeOnRow({ desktopPlatform: null, hostIsThisDevice: false, hostLabel: "dev-box", installed: true }), null);
    assert.equal(transcribeOnRow({ desktopPlatform: "darwin", hostIsThisDevice: true, hostLabel: "dev-box", installed: true }), null);
  });
  test("names the computer and the host's label, never 'host'", () => {
    const row = transcribeOnRow({ desktopPlatform: "darwin", hostIsThisDevice: false, hostLabel: "dev-box", installed: false });
    assert.deepEqual(row?.options.map((option) => option.label), ["Auto", "This Mac", "dev-box"]);
    for (const value of ["auto", "this-device", "host"] as const) assert.doesNotMatch(row!.hint(value), /\bhost\b/i);
    assert.match(row!.hint("auto"), /isn't installed in your Mac's Paseo/);
  });
});

describe("the cloud fallback's words (one helper, the bar and Settings)", () => {
  const local = "Whisper Turbo";
  test("no answer, a drop and the cap, full and short, with the host's name or none on this device", async () => {
    const { fallbackWords } = await import("../client/choices.ts");
    const host = "dev-box";
    assert.equal(fallbackWords({ provider: "Soniox", reason: "no-answer" }, { local, host }), "Soniox didn't answer, so Whisper Turbo on dev-box is finishing this");
    assert.equal(fallbackWords({ provider: "Soniox", reason: "no-answer" }, { local, host, short: true }), "Soniox didn't answer; Whisper Turbo now");
    assert.equal(fallbackWords({ provider: "Soniox", reason: "dropped", localFromMs: 42_500 }, { local, host }), "Soniox dropped at 0:42, so Whisper Turbo on dev-box is finishing this");
    assert.equal(fallbackWords({ provider: "Soniox", reason: "dropped", localFromMs: 42_500 }, { local, host, short: true }), "Soniox dropped; Whisper Turbo now");
    assert.equal(fallbackWords({ provider: "Soniox", reason: "cap" }, { local, host }), "Monthly cap reached, so Whisper Turbo on dev-box is transcribing");
    assert.equal(fallbackWords({ provider: "Soniox", reason: "cap" }, { local, host, short: true }), "Cap reached; Whisper Turbo now");
    assert.equal(fallbackWords({ provider: "Soniox", reason: "no-answer" }, { local, host: null }), "Soniox didn't answer, so Whisper Turbo is finishing this");
  });

  test("once it's done, it says which part the local model transcribed", async () => {
    const { fallbackWords } = await import("../client/choices.ts");
    assert.equal(fallbackWords({ provider: "Soniox", reason: "dropped", localFromMs: 42_000 }, { local, host: "dev-box", done: true }), "From 0:42 on, Whisper Turbo on dev-box transcribed this");
    assert.equal(fallbackWords({ provider: "Soniox", reason: "no-answer" }, { local, host: "dev-box", done: true }), "Whisper Turbo on dev-box transcribed this (Soniox didn't answer)", "done without a start time says why, never 'is finishing'");
    assert.equal(fallbackWords({ provider: "Soniox", reason: "cap" }, { local, host: "dev-box", done: true }), "Whisper Turbo on dev-box transcribed this (monthly cap reached)");
  });
});
