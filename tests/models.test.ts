import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash, pbkdf2 } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request as loopbackRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { CATALOG, FAMILY_FILES, HEBREW_ENGLISH, MIXED_PASS, choiceLabel, handlesChoice, offeredChoices, passesMixedCheck, type CatalogEntry, type LanguageChoice } from "../server/dictation-core/catalog.ts";
import { createDownloader, type DownloadProgress } from "../server/dictation-core/download.ts";
import { pickChoice, resolveModel } from "../server/dictation-core/model.ts";
import { DictationService } from "../server/service.ts";
import { describeSettings, dictationTools } from "../server/tools.ts";

describe("the model list is data", () => {
  test("every entry is complete: the files its family needs, a size, a checksum, languages and choices", () => {
    const ids = new Set<string>();
    for (const entry of CATALOG) {
      assert.ok(!ids.has(entry.id), `${entry.id} listed once`);
      ids.add(entry.id);
      for (const role of FAMILY_FILES[entry.family]) assert.ok(entry.files[role], `${entry.id} has its ${role} file`);
      assert.ok(entry.bytes > 1_000_000, `${entry.id} has a size to show before downloading`);
      const files = "archive" in entry.source ? [entry.source.archive] : entry.source.files;
      for (const file of files) {
        assert.match(file.sha256, /^[0-9a-f]{64}$/, `${entry.id} has a sha256`);
        assert.match(file.url, /^https:\/\//, `${entry.id} downloads over https`);
      }
      assert.equal(files.reduce((sum, file) => sum + file.bytes, 0), entry.bytes, `${entry.id}: the size shown is what downloads`);
      assert.ok(entry.handles.length > 0 && entry.choices.length > 0, `${entry.id} names its languages`);
      for (const choice of entry.choices) assert.ok(choice.covers.every((code) => entry.handles.includes(code)), `${entry.id}: ${choice.id} covers only languages it handles`);
      if (entry.defaultChoice) assert.ok(entry.choices.some((choice) => choice.id === entry.defaultChoice), `${entry.id}: its default is one of its choices`);
    }
  });

  test("ivrit.ai's Hebrew model is listed with its credit, as a Hebrew-only model", () => {
    const ivrit = CATALOG.find((entry) => entry.id === "ivrit-zipformer-he")!;
    assert.equal(ivrit.family, "online_transducer");
    assert.equal(ivrit.bytes, 72_316_960);
    assert.deepEqual(ivrit.credit, { name: "ivrit.ai", license: "CC BY 4.0", url: "https://huggingface.co/ivrit-ai/zipformer2-66m-streaming-he" });
    assert.deepEqual(ivrit.choices.map((choice) => choice.id), ["he"]);
    assert.doesNotMatch(ivrit.description, /English/, "it never promises English");
  });

  // Tom, 12-16: "why is there an English+Hebrew option at all if it's not actually feasable". A language option that
  // names more than one language is offered only with a mixed-language check that passed (MIXED_PASS), as data.
  test("every option that names more than one language carries a passing mixed-language check", () => {
    for (const entry of CATALOG) {
      for (const choice of offeredChoices(entry)) {
        if (!choice.id.includes("+")) continue;
        assert.ok(passesMixedCheck(choice.checks), `${entry.id}: ${choice.id} is offered without a passing mixed-language check`);
      }
    }
  });

  test("Hebrew + English failed its check (12-15 benchmark), so no local model offers it", () => {
    assert.deepEqual(HEBREW_ENGLISH.checks?.map((check) => [check.set, check.clips, check.wer, check.kept]), [["mid-sentence", 30, 63.1, 3], ["joined", 60, 56.5, 53.7]]);
    assert.equal(passesMixedCheck(HEBREW_ENGLISH.checks), false);
    assert.deepEqual(CATALOG.filter((entry) => offeredChoices(entry).some((choice) => choice.id === "he+en")).map((entry) => entry.id), []);
  });

  test("the check: every set measured and passing; no numbers means no option", () => {
    const pass = { wer: MIXED_PASS.maxWer, kept: MIXED_PASS.minKept, clips: 30, source: "made up" };
    assert.equal(passesMixedCheck(undefined), false);
    assert.equal(passesMixedCheck([]), false);
    assert.equal(passesMixedCheck([{ set: "mid-sentence", ...pass }]), false, "both sets, or it isn't checked");
    assert.equal(passesMixedCheck([{ set: "mid-sentence", ...pass }, { set: "joined", ...pass }]), true);
    assert.equal(passesMixedCheck([{ set: "mid-sentence", ...pass }, { set: "joined", ...pass, kept: 80 }]), false, "the second language's words kept");
    assert.equal(passesMixedCheck([{ set: "mid-sentence", ...pass, wer: 40 }, { set: "joined", ...pass }]), false);
    const unchecked: CatalogEntry = { ...CATALOG[0], choices: [...CATALOG[0].choices, { id: "fr+en", code: "", covers: ["fr", "en"] }] };
    assert.equal(offeredChoices(unchecked).some((choice) => choice.id === "fr+en"), false, "a mix in the data without numbers is never offered");
  });

  test("no model picks a language default on its own until the benchmark says (12-15 ruling)", () => {
    assert.deepEqual(CATALOG.filter((entry) => entry.defaultChoice).map((entry) => entry.id), []);
  });

  test("Parakeet v2 is English only; Whisper handles Hebrew, and can only force one language or detect", () => {
    const parakeet = CATALOG.find((entry) => entry.id === "parakeet-tdt-0.6b-v2-int8")!;
    const turbo = CATALOG.find((entry) => entry.id === "whisper-turbo")!;
    assert.equal(handlesChoice(parakeet, "he"), false);
    assert.equal(handlesChoice(turbo, "he"), true);
    assert.equal(handlesChoice(parakeet, "auto"), true);
    assert.deepEqual(turbo.choices.find((choice) => choice.id === "he"), { id: "he", code: "he", covers: ["he"] });
    assert.equal(turbo.choices.find((choice) => choice.id === "auto")!.code, "", "detect = an empty code");
    const mixed = CATALOG.flatMap((entry) => offeredChoices(entry).filter((choice) => choice.id.includes("+")).map((choice) => [entry.id, choice.id, choice.helper?.model]));
    assert.deepEqual(mixed, [], "no local model offers a mix: none passed the check");
  });

  test("choices read as plain words", () => {
    assert.equal(choiceLabel("auto"), "Detect");
    assert.equal(choiceLabel("he"), "Hebrew");
    assert.equal(choiceLabel("he+en"), "Hebrew + English");
  });
});

/** The real catalog, with a made-up passing check on Whisper's Hebrew + English: the helper plumbing stays tested. */
const MADE_UP_PASS = [{ set: "mid-sentence" as const, clips: 30, wer: 10, kept: 95, source: "made up for tests" }, { set: "joined" as const, clips: 60, wer: 10, kept: 95, source: "made up for tests" }];
function verifiedPairCatalog(): CatalogEntry[] {
  const pair: LanguageChoice = { ...HEBREW_ENGLISH, checks: MADE_UP_PASS };
  return CATALOG.map((entry) => (entry.family === "whisper" && entry.handles.length > 1 ? { ...entry, choices: [entry.choices[0], pair, ...entry.choices.slice(1).filter((choice) => choice.id !== "he+en")] } : entry));
}

// A made-up streaming Hebrew model, to show a non-Whisper entry drops in as data.
const streaming: CatalogEntry = {
  id: "example-he-streaming", label: "Example Hebrew (streaming)", description: "A test entry.", family: "online_transducer",
  files: { encoder: "encoder.onnx", decoder: "decoder.onnx", joiner: "joiner.onnx", tokens: "tokens.txt" }, folder: "example-he-streaming",
  handles: ["he"], choices: [{ id: "he", code: "", covers: ["he"] }], bytes: 2_000_000,
  source: { files: [{ name: "encoder.onnx", url: "https://example.com/e", bytes: 2_000_000, sha256: "0".repeat(64) }] },
};

describe("which model runs", () => {
  const home = "/home/user/.paseo";
  const paseoHas = (folder: string) => (path: string) => path.startsWith(`${home}/models/local-speech/${folder}/`);
  const config = { features: { dictation: { stt: { provider: "local", model: "whisper-turbo", language: "english" } } } };

  test("this plugin's choice overrides Paseo's setting; no choice follows it as before", () => {
    const exists = (path: string) => path.includes("sherpa-onnx-whisper-turbo") || path.includes("parakeet-tdt-0.6b-v2");
    assert.equal(resolveModel({ home, env: {}, config, exists }).spec?.id, "whisper-turbo");
    assert.equal(resolveModel({ home, env: {}, config, exists }).from, "paseo");
    const own = resolveModel({ home, env: {}, config, exists, choice: { model: "parakeet-tdt-0.6b-v2-int8" } });
    assert.equal(own.spec?.id, "parakeet-tdt-0.6b-v2-int8");
    assert.equal(own.from, "plugin");
  });

  test("models Paseo already downloaded keep using Paseo's files; others come from this plugin's folder", () => {
    const fromPaseo = resolveModel({ home, env: {}, config: {}, exists: paseoHas("sherpa-onnx-whisper-turbo"), choice: { model: "whisper-turbo" } });
    assert.equal(fromPaseo.spec?.dir, `${home}/models/local-speech/sherpa-onnx-whisper-turbo`);
    const ours = resolveModel({ home, env: {}, config: {}, exists: (path) => path.startsWith(`${home}/dictation/models/example-he-streaming/`), choice: { model: streaming.id }, catalog: [...CATALOG, streaming] });
    assert.equal(ours.spec?.dir, `${home}/dictation/models/example-he-streaming`);
    assert.equal(ours.spec?.family, "online_transducer");
    const paseoFolderOnly = resolveModel({ home, env: {}, config: {}, exists: (path) => path.startsWith(`${home}/models/local-speech/example-he-streaming/`), choice: { model: streaming.id }, catalog: [...CATALOG, streaming] });
    assert.equal(paseoFolderOnly.spec, null, "a model Paseo doesn't list is never read from Paseo's folder");
  });

  test("a verified mix with a helper: it loads with Whisper when it's here; until then Whisper detects alone, and says what's missing", () => {
    const catalog = verifiedPairCatalog();
    const ivritDir = `${home}/dictation/models/ivrit-zipformer2-66m-streaming-he`;
    const both = resolveModel({ home, env: {}, config, exists: (path) => paseoHas("sherpa-onnx-whisper-turbo")(path) || path.startsWith(`${ivritDir}/`), choice: { language: "he+en" }, catalog });
    assert.equal(both.spec?.id, "whisper-turbo");
    assert.equal(both.choice, "he+en");
    assert.equal(both.language, "", "Whisper decodes each part first, detecting");
    assert.equal(both.helper?.id, "ivrit-zipformer-he");
    assert.equal(both.helper?.dir, ivritDir);
    assert.equal(both.helper?.route, "non-latin");
    const alone = resolveModel({ home, env: {}, config, exists: paseoHas("sherpa-onnx-whisper-turbo"), choice: { language: "he+en" }, catalog });
    assert.equal(alone.spec?.id, "whisper-turbo", "the mic keeps working");
    assert.equal(alone.helper, undefined);
    assert.equal(alone.helperMissing, "ivrit-zipformer-he");
    assert.equal(alone.problem, undefined);
  });

  test("a saved Hebrew + English (offered before 12-16) runs Detect and says why in plain words", () => {
    const resolved = resolveModel({ home, env: {}, config, exists: paseoHas("sherpa-onnx-whisper-turbo"), choice: { language: "he+en" } });
    assert.equal(resolved.spec?.id, "whisper-turbo", "the mic keeps working");
    assert.equal(resolved.choice, "auto");
    assert.equal(resolved.helper, undefined);
    assert.equal(resolved.helperMissing, undefined, "nothing to download for an option that's gone");
    assert.equal(resolved.mismatch, "No local model handles Hebrew + English in one recording; Whisper Turbo uses Detect.");
  });

  test("a chosen model that isn't downloaded says so with its size", () => {
    const resolved = resolveModel({ home, env: {}, config, exists: () => false, choice: { model: "whisper-base" } });
    assert.equal(resolved.spec, null);
    assert.match(resolved.problem!, /Whisper Base isn't downloaded yet.*208 MB/);
  });

  test("the language: the person's choice, else Paseo's setting, else detect; a model that can't do it says so", () => {
    const turbo = CATALOG.find((entry) => entry.id === "whisper-turbo")!;
    const parakeet = CATALOG.find((entry) => entry.id === "parakeet-tdt-0.6b-v2-int8")!;
    assert.equal(pickChoice(turbo, "he", "english").choice.code, "he");
    assert.equal(pickChoice(turbo, undefined, "english").choice.code, "en");
    assert.equal(pickChoice(turbo, undefined, "english, hebrew").choice.id, "auto", "two languages: Whisper detects");
    assert.equal(pickChoice(turbo, undefined, undefined).choice.id, "auto");
    const mismatch = pickChoice(parakeet, "he", undefined);
    assert.equal(mismatch.choice.id, "en");
    assert.equal(mismatch.mismatch, "Parakeet v2 doesn't handle Hebrew; it uses English.");
    const withDefault = { ...turbo, defaultChoice: "he" };
    assert.equal(pickChoice(withDefault, undefined, "english").choice.id, "he", "a benchmark default beats Paseo's setting");
    const resolved = resolveModel({ home, env: {}, config, exists: paseoHas("sherpa-onnx-whisper-turbo"), choice: { language: "he" } });
    assert.equal(resolved.language, "he");
    assert.equal(resolved.choice, "he");
  });
});

describe("settings, tools and switching", () => {
  let home: string;
  before(async () => { home = await mkdtemp(join(tmpdir(), "dictation-models-")); });
  after(async () => { await rm(home, { recursive: true, force: true }); });

  test("choices are saved in settings.json next to keys other settings own, and survive a restart", async () => {
    await mkdir(join(home, "dictation"), { recursive: true });
    await writeFile(join(home, "dictation", "settings.json"), JSON.stringify({ transcribeOn: "this-device" }));
    const service = new DictationService({ home, serveSocket: false, engine: { transcribe: async () => "" } });
    await service.start();
    const saved = await service.setDictationSettings({ model: "whisper-base", language: "he", mainAction: "edit", enterKey: "edit" });
    assert.equal(saved.model, "whisper-base");
    assert.equal(saved.language, "he");
    assert.equal(saved.mainAction, "edit");
    assert.equal(saved.moreModels, false, "More models starts folded");
    assert.equal((await service.setDictationSettings({ moreModels: true })).moreModels, true);
    assert.match(saved.effective.problem ?? "", /isn't downloaded yet/);
    const file = JSON.parse(await readFile(join(home, "dictation", "settings.json"), "utf8"));
    assert.equal(file.transcribeOn, "this-device", "another setting's key is kept");
    await service.stop();
    const again = new DictationService({ home, serveSocket: false, engine: { transcribe: async () => "" } });
    await again.start();
    assert.equal(again.dictationSettings().model, "whisper-base");
    assert.equal(again.dictationSettings().moreModels, true, "the open More models survives a restart");
    const cleared = await again.setDictationSettings({ model: null, language: null });
    assert.equal(cleared.model, null);
    assert.equal(cleared.language, null);
    await assert.rejects(again.setDictationSettings({ model: "no-such-model" }), /isn't a model/);
    await assert.rejects(again.setDictationSettings({ language: "xx-nope" }), /isn't a language it knows/);
    await again.stop();
  });

  test("the models list shows which models handle the chosen language", async () => {
    const service = new DictationService({ home, serveSocket: false, engine: { transcribe: async () => "" } });
    await service.start();
    const settings = await service.setDictationSettings({ language: "he" });
    const by = (id: string) => settings.models.find((model) => model.id === id)!;
    assert.equal(by("whisper-turbo").handlesChoice, true);
    assert.equal(by("parakeet-tdt-0.6b-v2-int8").handlesChoice, false);
    assert.equal(by("whisper-turbo").files, "none");
    assert.match(describeSettings(settings), /parakeet-tdt-0\.6b-v2-int8 · Parakeet v2 · 482 MB · not downloaded · en · doesn't handle the chosen language/);
    await service.setDictationSettings({ language: null });
    await service.stop();
  });

  test("agent parity: list, switch, language and buttons through tools", async () => {
    const service = new DictationService({ home, serveSocket: false, engine: { transcribe: async () => "" } });
    await service.start();
    const tools = dictationTools(service);
    const tool = (name: string) => tools.find((candidate) => candidate.name === name)!;
    const listed = await tool("dictation_models").execute({}, {} as never);
    assert.match(listed.text ?? "", /whisper-turbo · Whisper Turbo · 564 MB/);
    const set = await tool("dictation_settings").execute({ model: "whisper-turbo", language: "en", mainAction: "edit" }, {} as never);
    assert.match(set.text ?? "", /Main button: the pencil/);
    await tool("dictation_settings").execute({ moreModels: true }, {} as never);
    assert.equal(service.dictationSettings().moreModels, true, "agents can open More models too");
    assert.equal(service.dictationSettings().model, "whisper-turbo");
    await assert.rejects(Promise.resolve(tool("dictation_model_delete").execute({ id: "nope" }, {} as never)), /isn't a model/);
    await service.setDictationSettings({ model: null, language: null, mainAction: "send", moreModels: false });
    await service.stop();
  });

  test("agent parity: \"auto\" is a value for the engine and the language, as the bar's menu offers", async () => {
    const service = new DictationService({ home, serveSocket: false, engine: { transcribe: async () => "" } });
    await service.start();
    const tool = dictationTools(service).find((candidate) => candidate.name === "dictation_settings")!;
    await tool.execute({ model: "whisper-base", language: "en" }, {} as never);
    const auto = await tool.execute({ model: "auto", language: "auto" }, {} as never);
    assert.equal(service.dictationSettings().model, null, "Auto: no pick, the plugin chooses");
    assert.equal(service.dictationSettings().language, "auto");
    assert.match(auto.text ?? "", /^Engine: Auto/m, "agents read the same word the menu shows");
    assert.equal((await service.setDictationSettings({ model: "auto" })).model, null, "the RPC takes it too");
    assert.match(tool.description, /"auto"/);
    await service.setDictationSettings({ model: null, language: null });
    await service.stop();
  });
});

describe("no choice, plans and the audit", () => {
  let home: string;
  const turbo = CATALOG.find((entry) => entry.id === "whisper-turbo")!;
  const base = CATALOG.find((entry) => entry.id === "whisper-base")!;
  const place = async (root: string, entry: CatalogEntry) => {
    await mkdir(join(root, entry.folder), { recursive: true });
    for (const file of Object.values(entry.files)) await writeFile(join(root, entry.folder, file), "x");
  };
  before(async () => {
    home = await mkdtemp(join(tmpdir(), "dictation-fresh-"));
    await writeFile(join(home, "config.json"), JSON.stringify({ features: { dictation: { stt: { provider: "local", model: "whisper-turbo" } } } }));
    await place(join(home, "models", "local-speech"), turbo);
    await place(join(home, "dictation", "models"), base);
  });
  after(async () => { await rm(home, { recursive: true, force: true }); });

  test("a fresh install with no choice uses Paseo's own dictation model, as before", async () => {
    const service = new DictationService({ home, serveSocket: false, engine: { transcribe: async () => "" } });
    await service.start();
    const settings = service.dictationSettings();
    assert.equal(settings.model, null);
    assert.equal(settings.effective.model, "whisper-turbo");
    assert.equal(settings.effective.from, "paseo");
    assert.equal(settings.effective.problem, undefined, "the mic works: no problem to show");
    assert.equal(settings.models.find((model) => model.id === "whisper-turbo")!.files, "paseo");
    assert.equal((await service.status()).problem, null);
    await service.stop();
  });

  test("download and delete plan first, act only with the plan's id, and are audited; the model in use can't be deleted", async () => {
    const service = new DictationService({ home, serveSocket: false, engine: { transcribe: async () => "" } });
    await service.start();
    const tools = dictationTools(service);
    const tool = (name: string) => tools.find((candidate) => candidate.name === name)!;
    const context = { agent: { id: "agent-1" } } as never;
    await service.setDictationSettings({ model: "whisper-base" });
    await assert.rejects(Promise.resolve(tool("dictation_model_delete").execute({ id: "whisper-base" }, context)), /is the model in use. Pick another model first/);
    await assert.rejects(Promise.resolve(tool("dictation_model_delete").execute({ id: "whisper-turbo" }, context)), /Paseo's own download/);
    await service.setDictationSettings({ model: null });
    const plan = await tool("dictation_model_delete").execute({ id: "whisper-base" }, context) as { text: string; structuredContent: { planId: string } };
    assert.match(plan.text, /Deletes Whisper Base's files \(208 MB\)/);
    assert.ok(existsSync(join(home, "dictation", "models", base.folder)), "a plan changes nothing");
    const wrong = await tool("dictation_model_delete").execute({ id: "whisper-base", planId: "made-up" }, context) as { isError?: boolean };
    assert.equal(wrong.isError, true);
    const again = await tool("dictation_model_delete").execute({ id: "whisper-base" }, context) as { structuredContent: { planId: string } };
    await tool("dictation_model_delete").execute({ id: "whisper-base", planId: again.structuredContent.planId }, context);
    assert.ok(!existsSync(join(home, "dictation", "models", base.folder)));
    const reused = await tool("dictation_model_delete").execute({ id: "whisper-base", planId: again.structuredContent.planId }, context) as { isError?: boolean };
    assert.equal(reused.isError, true, "a plan works once");
    const download = await tool("dictation_models").execute({ download: "whisper-base" }, context) as { text: string };
    assert.match(download.text, /Downloads Whisper Base \(208 MB\) from github\.com/);
    assert.deepEqual(service.downloads.progress(), [], "a plan starts nothing");
    const audit = (await readFile(join(home, "dictation", "audit.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(audit.map((entry) => [entry.what, entry.by]), [["settings", "settings"], ["settings", "settings"], ["model-delete", "agent agent-1"]]);
    // A mix that failed its check never runs as a mix: as the one list it's those two languages, detected within.
    const retired = (await tool("dictation_settings").execute({ language: "he+en" }, context)) as { structuredContent: { languages: string[]; effective: { language: string; helper?: string } } };
    assert.deepEqual([retired.structuredContent.languages, retired.structuredContent.effective.language, retired.structuredContent.effective.helper], [["he", "en"], "auto", undefined], "no helper, no mix");
    await service.setDictationSettings({ languages: null });
    assert.equal(service.dictationSettings().models.some((model) => model.choices.some((choice) => choice.id.includes("+"))), false, "Settings and the bar get no mix");
    await service.stop();
    // A verified mix (made-up numbers) plans its second model's download (72 MB) and starts nothing.
    const verified = new DictationService({ home, serveSocket: false, engine: { transcribe: async () => "" }, catalog: verifiedPairCatalog() });
    await verified.start();
    const verifiedTools = dictationTools(verified);
    const pair = await verifiedTools.find((candidate) => candidate.name === "dictation_settings")!.execute({ language: "he+en" }, context) as { text: string; structuredContent: { planId?: string } };
    assert.match(pair.text, /Needs: Hebrew \(ivrit\.ai\) \(72 MB\)/);
    assert.match(pair.text, /Downloads Hebrew \(ivrit\.ai\) \(72 MB\) from huggingface\.co.*By ivrit\.ai, CC BY 4\.0/);
    assert.ok(pair.structuredContent.planId);
    assert.deepEqual(verified.downloads.progress(), []);
    await verified.setDictationSettings({ language: null });
    await verified.stop();
  });
});

describe("downloads", () => {
  let dir: string;
  let server: Server;
  let base: string;
  let archive: Buffer;
  let honorRange = true;
  let requests: Array<string | undefined> = [];
  let cut: number | null = null;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "dictation-download-"));
    const src = join(dir, "src", "example-model");
    await mkdir(src, { recursive: true });
    for (const name of ["encoder.onnx", "decoder.onnx", "joiner.onnx", "tokens.txt"]) await writeFile(join(src, name), `${name} `.repeat(4000));
    execFileSync("tar", ["-cjf", join(dir, "model.tar.bz2"), "-C", join(dir, "src"), "example-model"]);
    archive = await readFile(join(dir, "model.tar.bz2"));
    server = createServer((req, res) => {
      if (req.url === "/moved") { res.writeHead(302, { location: "/model.tar.bz2" }); res.end(); return; }
      requests.push(req.headers.range);
      const range = /bytes=(\d+)-/.exec(req.headers.range ?? "");
      const from = honorRange && range ? Number(range[1]) : 0;
      const body = archive.subarray(from, cut ?? archive.length);
      res.writeHead(from ? 206 : 200, { "content-length": String(cut === null ? body.length : archive.length - from) });
      if (cut !== null) { res.write(body, () => setTimeout(() => res.destroy(), 30)); return; }
      res.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const entry = (sha256 = createHash("sha256").update(archive).digest("hex"), url = `${base}/moved`): CatalogEntry => ({
    id: "example-model", label: "Example", description: "", family: "online_transducer", folder: "example-model",
    files: { encoder: "encoder.onnx", decoder: "decoder.onnx", joiner: "joiner.onnx", tokens: "tokens.txt" },
    handles: ["he"], choices: [{ id: "he", code: "", covers: ["he"] }], bytes: archive.length,
    source: { archive: { url, bytes: archive.length, sha256 } },
  });

  test("downloads, checks the checksum, unpacks and renames into place, reporting progress", async () => {
    const models = join(dir, "models-a");
    const seen: DownloadProgress[] = [];
    const downloads = createDownloader({ loopbackRequest: loopbackRequest as never, dir: models, entry: () => entry(), onProgress: (progress) => seen.push(progress), progressMs: 0 });
    requests = [];
    assert.equal(downloads.start("example-model").state, "downloading");
    const done = await downloads.settled("example-model");
    assert.equal(done?.state, "done", done?.error);
    assert.ok(existsSync(join(models, "example-model", "tokens.txt")));
    assert.ok(!existsSync(join(models, ".downloads", "example-model.archive.part")), "no temp file left");
    assert.deepEqual([...new Set(seen.map((item) => item.state))], ["downloading", "verifying", "unpacking", "done"]);
    assert.ok(seen.some((item) => item.state === "downloading" && item.received > 0), "bytes show as they arrive");
    assert.equal(await downloads.remove("example-model"), true);
    assert.ok(!existsSync(join(models, "example-model")), "delete removes the files");
  });

  test("a stopped download resumes where it left off; a server that won't resume starts over", async () => {
    const models = join(dir, "models-b");
    const downloads = createDownloader({ loopbackRequest: loopbackRequest as never, dir: models, entry: () => entry(), progressMs: 0 });
    cut = Math.floor(archive.length / 2);
    downloads.start("example-model");
    const broken = await downloads.settled("example-model").finally(() => { cut = null; });
    assert.equal(broken?.state, "failed");
    const part = join(models, ".downloads", "example-model.archive.part");
    assert.ok((await stat(part)).size > 0, "the bytes so far are kept");
    assert.ok(!existsSync(join(models, "example-model")), "a half download never looks like a model");
    cut = null;
    requests = [];
    downloads.start("example-model");
    assert.equal((await downloads.settled("example-model"))?.state, "done");
    assert.match(requests[0] ?? "", /^bytes=\d+-$/, "resumed with a Range request");

    const models2 = join(dir, "models-c");
    await mkdir(join(models2, ".downloads"), { recursive: true });
    await writeFile(join(models2, ".downloads", "example-model.archive.part"), archive.subarray(0, 100));
    honorRange = false;
    const restart = createDownloader({ loopbackRequest: loopbackRequest as never, dir: models2, entry: () => entry(), progressMs: 0 });
    restart.start("example-model");
    assert.equal((await restart.settled("example-model"))?.state, "done", "a 200 answer to a Range request restarts from zero");
    honorRange = true;
  });

  test("a cut download's bytes are on disk before it says it failed, even on a busy machine", async () => {
    // A busy machine: once the first bytes arrive, every libuv thread is taken, so the .part file's write waits in the
    // queue while the server cuts the connection. "failed" must still mean every byte received is on disk and the
    // file is closed, or a quick Start again resumes from the wrong offset (the flake in the resume test under a full
    // verify). The size is read with statSync, which skips the queue, the moment the download says failed.
    const models = join(dir, "models-g");
    let busy: Promise<unknown>[] = [];
    const occupy = (progress: DownloadProgress) => {
      if (busy.length || progress.received === 0) return;
      busy = Array.from({ length: 16 }, () => new Promise((resolve) => pbkdf2("x", "y", 200_000, 32, "sha256", resolve)));
    };
    const downloads = createDownloader({ loopbackRequest: loopbackRequest as never, dir: models, entry: () => entry(), onProgress: occupy, progressMs: 0 });
    cut = Math.floor(archive.length / 2);
    downloads.start("example-model");
    const broken = await downloads.settled("example-model").finally(() => { cut = null; });
    const part = join(models, ".downloads", "example-model.archive.part");
    const onDisk = existsSync(part) ? statSync(part).size : 0;
    await Promise.all(busy);
    assert.ok(busy.length, "the machine was busy while bytes arrived");
    assert.equal(broken?.state, "failed");
    assert.ok(broken!.received > 0);
    assert.equal(onDisk, broken!.received, "every byte received is written before failed is reported");
    assert.match(broken?.error ?? "", /stopped early/, "the plain-words error, not the socket's");
  });

  test("a checksum mismatch deletes the file and says so", async () => {
    const models = join(dir, "models-d");
    const downloads = createDownloader({ loopbackRequest: loopbackRequest as never, dir: models, entry: () => entry("f".repeat(64)), progressMs: 0 });
    downloads.start("example-model");
    const failed = await downloads.settled("example-model");
    assert.equal(failed?.state, "failed");
    assert.match(failed?.error ?? "", /didn't match its checksum/);
    assert.ok(!existsSync(join(models, ".downloads", "example-model.archive.part")));
    assert.ok(!existsSync(join(models, "example-model")));
  });

  test("https only (plain http only to this machine), one download at a time, listed models only", async () => {
    const models = join(dir, "models-e");
    const insecure = createDownloader({ loopbackRequest: loopbackRequest as never, dir: models, entry: () => entry(undefined, "http://example.com/model.tar.bz2") });
    insecure.start("example-model");
    assert.match((await insecure.settled("example-model"))?.error ?? "", /https only/);
    const unknown = createDownloader({ loopbackRequest: loopbackRequest as never, dir: models, entry: () => undefined });
    assert.throws(() => unknown.start("nope"), /isn't a model this plugin lists/);
    const two = createDownloader({ loopbackRequest: loopbackRequest as never, dir: join(dir, "models-f"), entry: (id) => ({ ...entry(), id, label: id }) });
    two.start("first");
    assert.throws(() => two.start("second"), /one download at a time/);
    await two.settled("first");
  });
});

describe("allowed languages", () => {
  const home = "/home/user/.paseo";
  const all = () => true;
  const config = (model: string) => ({ features: { dictation: { stt: { provider: "local", model } } } });
  const resolve = (model: string, choice: { model?: string; language?: string; languages?: string[] }) => resolveModel({ home, env: {}, exists: all, config: config(model), choice });

  test("no list: today's choice, nothing limited", () => {
    const resolved = resolve("whisper-turbo", {});
    assert.equal(resolved.language, "");
    assert.deepEqual(resolved.allowed, []);
    assert.equal(resolved.mismatch, undefined);
  });

  test("Detect with a list: Whisper detects within it", () => {
    const resolved = resolve("whisper-turbo", { languages: ["pt", "nl"] });
    assert.equal(resolved.language, "");
    assert.deepEqual(resolved.allowed, ["pt", "nl"]);
  });

  test("one language in the list is forced", () => {
    const resolved = resolve("whisper-turbo", { languages: ["nl"] });
    assert.equal(resolved.language, "nl");
    assert.equal(resolved.choice, "nl");
  });

  test("a forced language from the list stays forced; one outside it that reached the engine anyway (Paseo's own language setting, a hand-edited file) detects within the list and says so", () => {
    assert.equal(resolve("whisper-turbo", { language: "pt", languages: ["pt", "nl"] }).language, "pt");
    const outside = resolve("whisper-turbo", { language: "ja", languages: ["pt", "nl"] });
    assert.equal(outside.language, "");
    assert.deepEqual(outside.allowed, ["pt", "nl"]);
    assert.match(outside.mismatch!, /Japanese isn't one of your languages/);
  });

  test("a model that handles none of them, or can't be limited, says so in plain words", () => {
    assert.match(resolve("parakeet-tdt-0.6b-v2-int8", { languages: ["pt"] }).mismatch!, /doesn't handle Portuguese/);
    assert.match(resolve("parakeet-tdt-0.6b-v3-int8", { languages: ["pt", "nl"] }).mismatch!, /can't be limited/);
    assert.equal(resolve("parakeet-tdt-0.6b-v2-int8", { languages: ["en", "pt"] }).mismatch, undefined, "an English-only model is inside a list with English");
  });

  test("no language is special: any code or English name, in the person's order", async () => {
    const { parseLanguages } = await import("../server/dictation-core/catalog.ts");
    assert.deepEqual(parseLanguages(["Dutch", "pt", "sw", "dutch"]), { codes: ["nl", "pt", "sw"], unknown: [] });
    assert.deepEqual(parseLanguages(["xq", "Elvish"]).unknown, ["xq", "Elvish"]);
  });

  test("agent parity: the settings tool takes the list, Settings reads it back, and the engine gets it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dictation-allowed-"));
    const service = new DictationService({ home: dir, serveSocket: false, engine: { transcribe: async () => "" } });
    await service.start();
    try {
      const tool = dictationTools(service).find((candidate) => candidate.name === "dictation_settings")!;
      const set = await tool.execute({ languages: ["Portuguese", "nl"] }, {} as never);
      assert.match(set.text ?? "", /^Languages: Portuguese, Dutch/m);
      assert.deepEqual(service.dictationSettings().languages, ["pt", "nl"]);
      assert.deepEqual((service as unknown as { target(): { allowed: string[] } }).target().allowed, [], "no Whisper here: nothing for the worker");
      assert.match(JSON.stringify(JSON.parse(await readFile(join(dir, "dictation", "settings.json"), "utf8"))), /"languages":\["pt","nl"\]/);
      await assert.rejects(Promise.resolve(tool.execute({ languages: ["Elvish"] }, {} as never)), /isn't a language/);
      await tool.execute({ languages: null }, {} as never);
      assert.equal(service.dictationSettings().languages, null, "null: back to Paseo's language setting");
      assert.match(tool.description, /languages/);
    } finally {
      await service.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("one languages list", () => {
  // Language and the languages list are one list (coordinator 12-18): empty = Detect any language, one = that language,
  // two or more = detect within them; no list stored = Paseo's own language setting. Every value here is invented.
  let dir: string;
  let service: DictationService;
  const tool = () => dictationTools(service).find((candidate) => candidate.name === "dictation_settings")!;
  const open = async (settings?: Record<string, unknown>, paseoLanguage?: string) => {
    dir = await mkdtemp(join(tmpdir(), "dictation-one-list-"));
    await mkdir(join(dir, "dictation"), { recursive: true });
    if (settings) await writeFile(join(dir, "dictation", "settings.json"), JSON.stringify(settings));
    const whisper = CATALOG.find((entry) => entry.id === "whisper-base")!;
    await mkdir(join(dir, "dictation", "models", whisper.folder), { recursive: true });
    for (const file of Object.values(whisper.files)) await writeFile(join(dir, "dictation", "models", whisper.folder, file), "x");
    await writeFile(join(dir, "config.json"), JSON.stringify({ features: { dictation: { stt: { provider: "local", model: "whisper-base", ...(paseoLanguage ? { language: paseoLanguage } : {}) } } } }));
    service = new DictationService({ home: dir, serveSocket: false, engine: { transcribe: async () => "" } });
    await service.start();
  };
  const close = async () => { await service.stop(); await rm(dir, { recursive: true, force: true }); };
  const stored = async () => JSON.parse(await readFile(join(dir, "dictation", "settings.json"), "utf8")) as Record<string, unknown>;
  const target = () => (service as unknown as { target(): { language: string; allowed: string[] } }).target();

  describe("existing settings carry over on load", () => {
    const cases: [string, Record<string, unknown>, string[] | undefined][] = [
      ["a forced language with no list: a list of that one", { language: "pt" }, ["pt"]],
      ["a forced language outside the list joins it, first", { language: "el", languages: ["pt", "nl"] }, ["el", "pt", "nl"]],
      ["a forced language inside the list moves first", { language: "nl", languages: ["pt", "nl"] }, ["nl", "pt"]],
      ["Detect plus a list keeps the list", { language: "auto", languages: ["pt", "nl"] }, ["pt", "nl"]],
      ["Detect with no list: Detect any language (an empty list)", { language: "auto" }, []],
      ["a list alone stays", { languages: ["pt", "nl"] }, ["pt", "nl"]],
      ["a retired mix becomes its languages", { language: "pt+nl" }, ["pt", "nl"]],
      ["nothing chosen: no list, Paseo's language setting", { mainAction: "edit" }, undefined],
    ];
    for (const [name, before, after] of cases) {
      test(name, async () => {
        await open(before);
        try {
          assert.deepEqual(service.dictationSettings().languages, after ?? null);
          const file = await stored();
          assert.equal("language" in file, false, "the old key is gone from the file");
          assert.deepEqual(file.languages, after);
          if (before.mainAction) assert.equal(file.mainAction, "edit", "keys it doesn't touch stay");
        } finally { await close(); }
      });
    }
  });

  test("what the list means: empty detects any language, one is that language, more detect within them", async () => {
    await open();
    try {
      await service.setDictationSettings({ languages: [] });
      assert.deepEqual([target().language, target().allowed, service.dictationSettings().effective.language], ["", [], "auto"]);
      await service.setDictationSettings({ languages: ["Portuguese"] });
      assert.deepEqual([target().language, service.dictationSettings().effective.language], ["pt", "pt"]);
      await service.setDictationSettings({ languages: ["pt", "nl"] });
      assert.deepEqual([target().language, target().allowed], ["", ["pt", "nl"]]);
    } finally { await close(); }
  });

  test("Paseo's own language setting keeps working: no list follows it, and null goes back to it", async () => {
    await open(undefined, "dutch");
    try {
      assert.equal(service.dictationSettings().languages, null);
      assert.equal(service.dictationSettings().effective.language, "nl", "Paseo's setting");
      await service.setDictationSettings({ languages: ["pt"] });
      assert.equal(service.dictationSettings().effective.language, "pt");
      await service.setDictationSettings({ languages: null });
      assert.equal(service.dictationSettings().languages, null);
      assert.equal(service.dictationSettings().effective.language, "nl", "back to Paseo's setting");
      assert.equal("languages" in await stored(), false);
    } finally { await close(); }
  });

  test("agent parity: dictation_settings takes the one list and describes it", async () => {
    await open();
    try {
      const set = await tool().execute({ languages: ["Portuguese", "nl"] }, {} as never);
      assert.match(set.text ?? "", /^Languages: Portuguese, Dutch \(pt, nl\); detects which of them you speak/m);
      assert.match((await tool().execute({ languages: ["pt"] }, {} as never)).text ?? "", /^Languages: Portuguese \(pt\); always Portuguese/m);
      assert.match((await tool().execute({ languages: [] }, {} as never)).text ?? "", /^Languages: none listed; detects any language/m);
      assert.match((await tool().execute({ languages: null }, {} as never)).text ?? "", /^Languages: Paseo's language setting/m);
      assert.match(tool().description, /languages: one list/);
      assert.doesNotMatch(tool().description, /Your languages|forced/);
    } finally { await close(); }
  });

  test("the old language field maps onto the list, with a clear error on conflict", async () => {
    await open();
    try {
      assert.deepEqual((await service.setDictationSettings({ language: "pt" })).languages, ["pt"], "one code: that one");
      assert.deepEqual((await service.setDictationSettings({ language: "auto" })).languages, [], "auto with one: Detect any");
      await service.setDictationSettings({ languages: ["pt", "nl"] });
      assert.deepEqual((await service.setDictationSettings({ language: "auto" })).languages, ["pt", "nl"], "auto keeps a list of two or more");
      assert.equal((await service.setDictationSettings({ language: null })).languages, null, "null: Paseo's language setting");
      assert.deepEqual((await tool().execute({ language: "nl" }, {} as never)).structuredContent!.languages, ["nl"], "the tool too");
      assert.deepEqual((await service.setDictationSettings({ language: "pt", languages: ["pt"] })).languages, ["pt"], "both, agreeing");
      await assert.rejects(service.setDictationSettings({ language: "en", languages: ["pt", "nl"] }), /language "en" and languages \(pt, nl\) disagree/);
      await assert.rejects(Promise.resolve(tool().execute({ language: "auto", languages: ["pt"] }, {} as never)), /disagree/);
      await assert.rejects(service.setDictationSettings({ language: "Elvish" }), /"Elvish" isn't a language it knows/);
      assert.deepEqual(service.dictationSettings().languages, ["pt"], "nothing changed since the last change that agreed");
    } finally { await close(); }
  });

  test("a name it doesn't know is named, never dropped, in Settings' save path and the tool", async () => {
    await open({ languages: ["nl"] });
    try {
      const { saveLanguages } = await import("../client/choices.ts");
      const change = (patch: Parameters<DictationService["setDictationSettings"]>[0]) => service.setDictationSettings(patch).then(() => undefined);
      assert.match((await saveLanguages("Portugese, Dutch, Flemmish", change))!, /"Portugese" and "Flemmish" aren't languages it knows/);
      await assert.rejects(Promise.resolve(tool().execute({ languages: ["Portugese"] }, {} as never)), /"Portugese" isn't a language it knows/);
      assert.deepEqual(service.dictationSettings().languages, ["nl"], "the saved list is untouched");
      assert.equal(await saveLanguages("", change), null);
      assert.deepEqual(service.dictationSettings().languages, [], "an empty field saves Detect any language, not Paseo's setting");
    } finally { await close(); }
  });
});

describe("the languages control lines up with the settings rows", () => {
  test("its field and its error line sit inside RowInset", async () => {
    const page = await readFile(new URL("../client/models.tsx", import.meta.url), "utf8");
    const row = page.slice(page.indexOf("function LanguagesControl"), page.indexOf("/** The language the person chose"));
    const inset = row.slice(row.indexOf("<RowInset>"), row.lastIndexOf("</RowInset>"));
    assert.ok(inset.includes('testID="dictation-languages"'), "the field");
    assert.ok(inset.includes("{problem ?"), "the error line");
    assert.equal(page.includes('label="Language"'), false, "no second language control");
  });
});

describe("an error shows once, next to its field", () => {
  // 12-18 renders: Your languages' error showed under its field and again, without the rows' inset, as the section's
  // error line. A change whose caller shows the error inline passes { inline: true }.
  test("every change with its own inline error passes inline", async () => {
    for (const file of ["models.tsx", "cloud-key.tsx"]) {
      const source = await readFile(new URL(`../client/${file}`, import.meta.url), "utf8");
      const calls = source.split("\n").filter((line) => /api\.change\(/.test(line) && /setProblem|saveLanguages?\(/.test(line));
      assert.ok(calls.length > 0, file);
      for (const line of calls) assert.match(line, /\{ inline: true \}/, `${file}: ${line.trim().slice(0, 90)}`);
    }
  });
});

describe("Detect any language is one Save away from Paseo's setting", () => {
  // 12-18 renders: following Paseo's setting the field is empty and Save stayed disabled, so the empty list (Detect any
  // language) couldn't be saved at all.
  test("Save is enabled while no list is stored, even with nothing typed", async () => {
    const page = await readFile(new URL("../client/models.tsx", import.meta.url), "utf8");
    const control = page.slice(page.indexOf("function LanguagesControl"), page.indexOf("/** The language the person chose"));
    assert.match(control, /disabled=\{draft === null && data\.languages !== null\}/);
  });
});

describe("a single pick in the bar keeps the list one tap away (the service)", () => {
  test("the last list of two or more is remembered across picks and restarts; Settings still shows only the current list", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dictation-recent-"));
    const start = async () => { const s = new DictationService({ home: dir, serveSocket: false, engine: { transcribe: async () => "" } }); await s.start(); return s; };
    let service = await start();
    try {
      assert.equal(service.dictationSettings().recentLanguages, null, "nothing to remember yet");
      await service.setDictationSettings({ languages: ["pt", "nl"] });
      const picked = await service.setDictationSettings({ languages: ["nl"] });
      assert.deepEqual([picked.languages, picked.recentLanguages], [["nl"], ["pt", "nl"]]);
      await service.setDictationSettings({ languages: [] });
      await service.stop();
      service = await start();
      assert.deepEqual(service.dictationSettings().recentLanguages, ["pt", "nl"], "survives a restart");
      const back = await service.setDictationSettings({ languages: service.dictationSettings().recentLanguages! });
      assert.deepEqual(back.languages, ["pt", "nl"], "one tap restores it");
      await service.setDictationSettings({ languages: ["el", "pt", "nl"] });
      await service.setDictationSettings({ languages: ["el"] });
      assert.deepEqual(service.dictationSettings().recentLanguages, ["el", "pt", "nl"], "the latest list of two or more");
    } finally {
      await service.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an old file's list of two or more is remembered when the first single pick replaces it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dictation-recent-old-"));
    await mkdir(join(dir, "dictation"), { recursive: true });
    await writeFile(join(dir, "dictation", "settings.json"), JSON.stringify({ language: "auto", languages: ["pt", "nl"] }));
    const service = new DictationService({ home: dir, serveSocket: false, engine: { transcribe: async () => "" } });
    await service.start();
    try {
      assert.deepEqual((await service.setDictationSettings({ languages: ["pt"] })).recentLanguages, ["pt", "nl"]);
    } finally {
      await service.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
