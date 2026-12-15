import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { chipWords, recommendWords, transcribeOnRow, downloadFraction, downloading, downloadWords, hasMoreLanguages, languageOptions, languagesWords } from "../client/choices.ts";
import type { DictationSettings, ModelInfo } from "../shared/contracts.ts";

const whisper: ModelInfo = {
  id: "whisper-turbo", label: "Whisper Turbo", description: "", bytes: 563_790_207, handles: ["en", "he", "fr", "de", "es", "ru", "ar"], handlesChoice: true, files: "paseo",
  choices: [{ id: "auto", label: "Detect" }, { id: "he+en", label: "Hebrew + English", needs: "ivrit-zipformer-he", recommended: true }, { id: "en", label: "English" }, { id: "fr", label: "French" }, { id: "he", label: "Hebrew" }, { id: "ar", label: "Arabic" }],
};
const parakeet: ModelInfo = { id: "parakeet-tdt-0.6b-v2-int8", label: "Parakeet v2", description: "", bytes: 482_440_461, handles: ["en"], handlesChoice: false, files: "none", choices: [{ id: "en", label: "English" }] };
const settings = (language: string | null, mismatch?: string): DictationSettings => ({
  model: null, language, mainAction: "send", enterKey: "send", models: [whisper, parakeet],
  effective: { model: "whisper-turbo", label: "Whisper Turbo", language: language ?? "auto", languageLabel: language === "he" ? "Hebrew" : "Detect", from: "paseo", ...(mismatch ? { mismatch } : {}) },
});

describe("model and language words", () => {
  test("the short language list: Hebrew + English, Detect, Hebrew, English, plus the one in use", () => {
    assert.deepEqual(languageOptions(whisper, "auto").map((choice) => choice.id), ["he+en", "auto", "he", "en"]);
    assert.deepEqual(languageOptions(whisper, "fr").map((choice) => choice.id), ["he+en", "auto", "he", "en", "fr"]);
    assert.deepEqual(languageOptions(whisper, null, true).map((choice) => choice.id), ["he+en", "auto", "he", "en", "ar", "fr"], "all: pinned first, then by name");
    assert.equal(languageOptions(whisper, null)[0].id, "he+en");
    assert.equal(recommendWords(whisper, null, 72_316_960), "Hebrew + English is recommended if you mix the two (72 MB more).");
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
