import { NOTE_MAX } from "../server/dictation-core/cloud.ts";
import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { ENGINE_WORDS, autoEngine, checkedEngine, fallbackWords, menuEngines, menuLabel, menuLanguages, menuWords, pickEngine, languageHint, recommendWords, splitModels, transcribeOnRow, downloadFraction, downloading, downloadWords, languageOptions, languagesWords } from "../client/choices.ts";
import type { DictationSettings, ModelInfo } from "../shared/contracts.ts";

// A made-up verified mix ("he+en" with a helper, recommended): the client shows whatever the server offers.
const whisper: ModelInfo = {
  id: "whisper-turbo", label: "Whisper Turbo", description: "", bytes: 563_790_207, handles: ["en", "he", "fr", "de", "es", "ru", "ar"], handlesChoice: true, files: "paseo",
  choices: [{ id: "auto", label: "Detect" }, { id: "he+en", label: "Hebrew + English", needs: "ivrit-zipformer-he", recommended: true }, { id: "en", label: "English" }, { id: "fr", label: "French" }, { id: "he", label: "Hebrew" }, { id: "ar", label: "Arabic" }],
};
const parakeet: ModelInfo = { id: "parakeet-tdt-0.6b-v2-int8", label: "Parakeet v2", description: "", bytes: 482_440_461, handles: ["en"], handlesChoice: false, files: "none", choices: [{ id: "en", label: "English" }] };
const settings = (language: string | null, mismatch?: string): DictationSettings => ({
  model: null, language, languages: [], mainAction: "send", enterKey: "send", moreModels: false, models: [whisper, parakeet],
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
    assert.deepEqual(languageOptions(parakeet, "en").map((choice) => choice.id), ["en"]);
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

describe("the bar's menu: engine and language", () => {
  const tiny: ModelInfo = { id: "whisper-tiny-en", label: "Whisper Tiny (English)", description: "", bytes: 118_071_777, handles: ["en"], handlesChoice: true, files: "plugin", choices: [{ id: "en", label: "English" }] };
  const ivrit: ModelInfo = { id: "ivrit-zipformer-he", label: "Hebrew (ivrit.ai)", description: "", bytes: 72_316_960, handles: ["he"], handlesChoice: false, files: "none", choices: [{ id: "he", label: "Hebrew" }] };
  const pulling: ModelInfo = { ...parakeet, id: "parakeet-tdt-0.6b-v3-int8", label: "Parakeet v3", files: "none", download: { state: "downloading", received: 1, total: 2 } };
  const on = (patch: Partial<DictationSettings>, effective: Partial<DictationSettings["effective"]> = {}): DictationSettings => {
    const base = settings(null);
    return { ...base, models: [whisper, { ...parakeet, files: "plugin" }, tiny, ivrit, pulling], ...patch, effective: { ...base.effective, ...effective } };
  };

  test("the button says Auto until something is picked, then the engine's short name and the language", () => {
    assert.equal(menuWords(on({})), ENGINE_WORDS.auto);
    assert.equal(menuWords(on({ language: "auto" })), "Auto", "Auto language is still Auto");
    assert.equal(menuWords(on({ model: "whisper-tiny-en" }, { model: "whisper-tiny-en", label: "Whisper Tiny (English)", language: "en", languageLabel: "English" })), "Whisper Tiny", "short name, no parenthesis");
    assert.equal(menuWords(on({ language: "he" }, { language: "he", languageLabel: "Hebrew" })), "Hebrew");
    assert.equal(menuWords(on({ model: "parakeet-tdt-0.6b-v2-int8", language: "en" }, { model: "parakeet-tdt-0.6b-v2-int8", label: "Parakeet v2", language: "en", languageLabel: "English" })), "Parakeet v2 · English");
  });

  test("its accessible label names the real engine and language, even when it shows Auto", () => {
    assert.equal(menuLabel(on({})), "Engine and language: Auto, now Whisper Turbo; language: detects it");
    assert.equal(menuLabel(on({ language: "he" }, { language: "he", languageLabel: "Hebrew" })), "Engine and language: Auto, now Whisper Turbo; language: Hebrew");
    assert.equal(menuLabel(on({ model: "parakeet-tdt-0.6b-v2-int8" }, { model: "parakeet-tdt-0.6b-v2-int8", label: "Parakeet v2", language: "en", languageLabel: "English" })), "Engine and language: Parakeet v2; language: English");
  });

  test("Auto resolves to the keyed cloud provider, else the local engine in effect", () => {
    assert.equal(autoEngine(on({}))?.label, "Whisper Turbo");
    // As the server sends it: effective.now names the provider while it's the one transcribing.
    const cloud = (hasKey: boolean, isDefault = true) => on({ cloud: { providers: [{ id: "acme", label: "Acme Speech", languages: ["he", "en"] }], provider: "acme", hasKey, terms: [], cap: null, engine: null, isDefault, active: hasKey && isDefault } }, hasKey && isDefault ? { now: { via: "cloud", label: "Acme Speech", language: "auto", languageLabel: "Detect" } } : {});
    assert.equal(autoEngine(cloud(false))?.label, "Whisper Turbo", "no key: local");
    assert.equal(autoEngine(cloud(true))?.label, "Acme Speech");
    assert.deepEqual(autoEngine(cloud(true))?.choices.map((choice) => choice.id), ["auto", "he", "en"], "the provider's own languages");
    const withAuto = on({ cloud: { ...cloud(true).cloud!, providers: [{ id: "acme", label: "Acme Speech", languages: ["auto", "he", "en"] }] } });
    assert.deepEqual(autoEngine(withAuto)?.choices.map((choice) => choice.id), ["auto", "he", "en"], "a provider that lists auto itself gets one Auto, not two (12-16 render)");
    assert.match(menuLabel(cloud(true)), /Auto, now Acme Speech/);
    const capped = on({ cloud: { ...cloud(true).cloud!, cap: { usd: 10, spentUsd: 10 } } });
    assert.equal(autoEngine(capped)?.label, "Whisper Turbo", "at the monthly cap Auto runs the local engine");
    assert.equal(autoEngine(on({ model: "whisper-base" })), null, "a pick isn't Auto");
  });

  test("the bar names the engine transcribing (settings' engine now), and the local one while it stands in", () => {
    // 12-16, Tom on beta.9: Whisper Turbo picked before #43, Soniox keyed and transcribing; the bar said "Whisper Turbo · Detect".
    const soniox = { via: "cloud" as const, label: "Soniox", language: "he+en", languageLabel: "Hebrew + English" };
    const keyed = on({ model: "whisper-turbo", language: "he+en", cloud: { providers: [{ id: "soniox", label: "Soniox", languages: ["auto", "en", "he", "he+en"] }], provider: "soniox", hasKey: true, terms: [], cap: null, engine: null, isDefault: true, active: true } }, { now: soniox });
    assert.equal(menuWords(keyed), "Soniox · Hebrew + English");
    assert.equal(menuLabel(keyed), "Engine and language: Soniox; language: Hebrew + English");
    assert.deepEqual(menuLanguages(keyed).map((choice) => choice.id).sort(), ["auto", "en", "he", "he+en"], "the languages Soniox takes, not Whisper's");
    const auto = { ...keyed, model: null };
    assert.equal(menuWords(auto), "Hebrew + English", "Auto: the language only");
    assert.equal(menuLabel(auto), "Engine and language: Auto, now Soniox; language: Hebrew + English");
    // Falling back: the local engine and its own language, never the provider.
    const fallback = { provider: "Soniox", reason: "dropped" as const, localFromMs: 4000 };
    assert.equal(menuWords(keyed, fallback), "Whisper Turbo");
    assert.equal(menuLabel(keyed, fallback), "Engine and language: Whisper Turbo; language: detects it");
    // The menu's check follows what runs: Auto (now Soniox), not the stored Whisper Turbo.
    assert.deepEqual(checkedEngine(keyed), "auto");
    assert.deepEqual(checkedEngine(on({ model: "whisper-turbo" }, { now: { via: "local", label: "Whisper Turbo", language: "auto", languageLabel: "Detect" } })), "whisper-turbo");
  });

  test("engines: only the ones that can run now (downloaded, not mid-download); the rest live in Settings", () => {
    assert.deepEqual(menuEngines(on({})).map((model) => model.id), ["whisper-turbo", "parakeet-tdt-0.6b-v2-int8", "whisper-tiny-en"]);
  });

  test("languages follow the engine in effect, Auto's resolved one included; a choice needing a missing model isn't offered", () => {
    assert.deepEqual(menuLanguages(on({})).map((choice) => choice.id), ["auto", "he", "en"], "Whisper: no Hebrew + English until ivrit.ai is downloaded");
    const withIvrit = on({ models: [whisper, { ...ivrit, files: "plugin" }] });
    assert.deepEqual(menuLanguages(withIvrit).map((choice) => choice.id), ["he+en", "auto", "he", "en"]);
    const parakeetOn = on({ model: "parakeet-tdt-0.6b-v2-int8" }, { model: "parakeet-tdt-0.6b-v2-int8", label: "Parakeet v2", language: "en", languageLabel: "English" });
    assert.deepEqual(menuLanguages(parakeetOn).map((choice) => choice.id), ["en"], "Parakeet: English only");
  });

  test("picking an engine keeps the language when it handles it, otherwise its own first choice (no mismatch warning)", () => {
    const hebrew = on({ language: "he" }, { language: "he", languageLabel: "Hebrew" });
    assert.deepEqual(pickEngine(hebrew, "parakeet-tdt-0.6b-v2-int8"), { model: "parakeet-tdt-0.6b-v2-int8", languages: ["en"] });
    assert.deepEqual(pickEngine(on({ language: "en" }, { language: "en" }), "parakeet-tdt-0.6b-v2-int8"), { model: "parakeet-tdt-0.6b-v2-int8" });
    assert.deepEqual(pickEngine(hebrew, "auto"), { model: "auto" });
  });

  test("the fallback line is plain words, one line: the full sentence on wide bars, a short one on phones", () => {
    const where = { local: "Whisper Turbo", host: "dev-box" };
    assert.equal(fallbackWords({ provider: "Soniox", reason: "no-answer" }, where), "Soniox didn't answer, so Whisper Turbo on dev-box is finishing this");
    assert.equal(fallbackWords({ provider: "Soniox", reason: "dropped", localFromMs: 42_000 }, where), "Soniox dropped at 0:42, so Whisper Turbo on dev-box is finishing this");
    assert.equal(fallbackWords({ provider: "Soniox", reason: "cap" }, where), "Monthly cap reached, so Whisper Turbo on dev-box is transcribing");
    assert.equal(fallbackWords({ provider: "Soniox", reason: "dropped", localFromMs: 42_000 }, { ...where, done: true }), "From 0:42 on, Whisper Turbo on dev-box transcribed this");
    assert.equal(fallbackWords({ provider: "Soniox", reason: "no-answer" }, { ...where, done: true }), "Whisper Turbo on dev-box transcribed this (Soniox didn't answer)", "done without a start time says why, never 'is finishing'");
    assert.equal(fallbackWords({ provider: "Soniox", reason: "cap" }, { ...where, done: true }), "Whisper Turbo on dev-box transcribed this (monthly cap reached)");
    assert.equal(fallbackWords({ provider: "Soniox", reason: "no-answer" }, { local: "Whisper Turbo", host: null }), "Soniox didn't answer, so Whisper Turbo is finishing this", "no host when it runs here");
    assert.equal(fallbackWords({ provider: "Soniox", reason: "no-answer" }, { ...where, short: true }), "Soniox down; Whisper Turbo now");
    assert.equal(fallbackWords({ provider: "Soniox", reason: "dropped", localFromMs: 42_000 }, { ...where, short: true }), "Soniox dropped; Whisper Turbo now");
    // An empty answer for audio (12-16: 9 s of quiet speech came back as nothing): the local model has another listen.
    assert.equal(fallbackWords({ provider: "Soniox", reason: "empty" }, where), "Soniox heard no words, so Whisper Turbo on dev-box is finishing this");
    assert.equal(fallbackWords({ provider: "Soniox", reason: "empty" }, { ...where, done: true }), "Whisper Turbo on dev-box transcribed this (Soniox heard no words)");
    assert.equal(fallbackWords({ provider: "Soniox", reason: "empty" }, { ...where, short: true }), "Soniox silent; Whisper Turbo now");
    for (const reason of ["no-answer", "dropped", "cap", "empty"] as const) {
      const short = fallbackWords({ provider: "Soniox", reason, localFromMs: 42_000 }, { ...where, short: true });
      assert.ok(short.length <= NOTE_MAX && !short.includes("\n"), `fits one phone line (NOTE_MAX; at 40 the 12-16 phone render cut "now" off): ${short}`);
    }
  });
});

describe("the bar's menu follows the one languages list", () => {
  // Invented values. Each row sets the one list: Auto = [] (Detect any), a language = [that one], the list's own row
  // (two or more) = the list.
  test("rows: the list first when it has two or more, then Auto, then single languages; the check follows the list", async () => {
    const { menuLanguageRows } = await import("../client/choices.ts");
    const rows = (languages: string[] | null) => menuLanguageRows({ ...settings(null), languages }).map((row) => `${row.checked ? "*" : ""}${row.label}=${row.patch.languages.join("+") || "[]"}`);
    assert.deepEqual(rows([]).slice(0, 1), ["*Auto=[]"], "empty: Auto is checked");
    assert.ok(rows(["pt"]).includes("*Portuguese=pt"), "one: that language is checked");
    const two = rows(["pt", "nl"]);
    assert.equal(two[0], "*Portuguese, Dutch=pt+nl", "two: the list itself, checked, first");
    assert.ok(two.includes("Portuguese=pt") && two.includes("Dutch=nl") && two.includes("Auto=[]"));
    assert.equal(new Set(two).size, two.length, "no row twice");
  });

  test("with no list (Paseo's language setting) the check follows the language in effect", async () => {
    const { menuLanguageRows } = await import("../client/choices.ts");
    const checked = menuLanguageRows({ ...settings(null), languages: null }).filter((row) => row.checked).map((row) => row.patch.languages);
    assert.equal(checked.length, 1);
  });

  test("an engine pick that has to change the language sets the list too", () => {
    const parakeetOnly = { ...settings(null), languages: ["pt"] };
    assert.deepEqual(pickEngine({ ...parakeetOnly, effective: { ...parakeetOnly.effective, language: "pt" } }, "parakeet-tdt-0.6b-v2-int8"), { model: "parakeet-tdt-0.6b-v2-int8", languages: ["en"] });
  });
});

describe("a single pick in the bar keeps the list one tap away", () => {
  // Coordinator 12-18: picking one language in the bar must not lose a list of two or more. Invented values.
  test("the remembered list stays the first row, unchecked, and one tap sets it back", async () => {
    const { menuLanguageRows } = await import("../client/choices.ts");
    const rows = menuLanguageRows({ ...settings(null), languages: ["pt"], recentLanguages: ["pt", "nl"] });
    assert.deepEqual([rows[0]!.label, rows[0]!.checked, rows[0]!.patch.languages], ["Portuguese, Dutch", false, ["pt", "nl"]]);
    assert.ok(rows.some((row) => row.checked && row.patch.languages.join() === "pt"), "the single pick is the one checked");
    const empty = menuLanguageRows({ ...settings(null), languages: [], recentLanguages: ["pt", "nl"] });
    assert.equal(empty[0]!.label, "Portuguese, Dutch", "after Auto too");
    assert.equal(menuLanguageRows({ ...settings(null), languages: [], recentLanguages: null })[0]!.label, "Auto", "never a list: no row for one");
  });
});
