import { strict as assert } from "node:assert";
import { afterEach, describe, test } from "node:test";
import type { CloudStream, CloudText } from "../server/dictation-core/cloud.ts";
import { SONIOX, sonioxProvider } from "../server/soniox.ts";
import { MOCK_HE, RECORDED, startMock, type Mock } from "./soniox-mock.ts";

// Invented key and words only; no call ever leaves 127.0.0.1.
const KEY = "snx-invented-key-55aa";
const frame = (word: number, ms = 250) => new Uint8Array(ms * 32).fill(word);
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, label: string) {
  for (let i = 0; i < 1000; i++) { if (check()) return; await tick(); }
  throw new Error(`timed out waiting for ${label}`);
}

let mock: Mock | null = null;
afterEach(async () => { await mock?.close(); mock = null; });

async function open(options: { terms?: string[]; language?: string; languages?: string[]; pingMs?: number; log?: string[] } = {}) {
  const texts: CloudText[] = [];
  const errors: Error[] = [];
  const provider = sonioxProvider({ url: mock!.url, pingMs: options.pingMs, log: (line) => options.log?.push(line) });
  const stream: CloudStream = await provider.open({ key: KEY, language: options.language ?? "auto", sampleRate: 16_000, ...(options.terms ? { terms: options.terms } : {}), ...(options.languages ? { languages: options.languages } : {}), onText: (text) => texts.push(text), onError: (error) => errors.push(error) });
  return { stream, texts, errors };
}

describe("the Soniox adapter", () => {
  test("its catalog data: stt-rt-v6, the published rate, languages it handles", () => {
    assert.equal(SONIOX.model, "stt-rt-v6");
    assert.deepEqual(SONIOX.rate, { usdPerHour: 0.12, source: "soniox.com/pricing, read 2026-12-16" });
    assert.equal(SONIOX.url, "wss://stt-rt.soniox.com/transcribe-websocket");
  });

  test("the start message: 16 kHz PCM, no language hints of its own, language tags, reconnect; the key only in the connection, never in a message", async () => {
    mock = await startMock({ key: KEY });
    const { stream } = await open({ terms: ["Paseo", "Follow-up"] });
    await until(() => mock!.starts.length === 1, "start");
    const start = mock.starts[0]!;
    assert.deepEqual(start, {
      model: "stt-rt-v6", audio_format: "pcm_s16le", sample_rate: 16000, num_channels: 1,
      enable_language_identification: true, enable_reconnect: true, context: { terms: ["Paseo", "Follow-up"] },
    });
    assert.ok(!JSON.stringify(mock.starts).includes(KEY));
    stream.close();
  });

  test("no terms set: no context at all (nothing about the workspace goes out); one language: one hint", async () => {
    mock = await startMock({ key: KEY });
    const { stream } = await open({ language: "en" });
    await until(() => mock!.starts.length === 1, "start");
    assert.equal("context" in mock.starts[0]!, false);
    assert.deepEqual(mock.starts[0]!.language_hints, ["en"]);
    stream.close();
  });

  test("the person's languages are its language hints, strict, in their order; none listed, none sent", async () => {
    mock = await startMock({ key: KEY });
    const listed = await open({ languages: ["nl", "pt"] });
    await until(() => mock!.starts.length === 1, "start");
    assert.deepEqual(mock.starts[0]!.language_hints, ["nl", "pt"]);
    assert.equal(mock.starts[0]!.language_hints_strict, true);
    listed.stream.close();
    const forced = await open({ language: "en", languages: ["nl", "en"] });
    await until(() => mock!.starts.length === 2, "second start");
    assert.deepEqual(mock.starts[1]!.language_hints, ["en"], "a forced language from the list: that one");
    assert.equal(mock.starts[1]!.language_hints_strict, true);
    forced.stream.close();
    const none = await open();
    await until(() => mock!.starts.length === 3, "third start");
    assert.equal("language_hints" in mock.starts[2]!, false, "no list: Soniox detects any language");
    assert.equal("language_hints_strict" in mock.starts[2]!, false);
    none.stream.close();
  });

  test("live partials, then Done: finalize and end right away, the whole text, the socket closed", async () => {
    mock = await startMock({ key: KEY });
    const { stream, texts, errors } = await open();
    for (const word of [0, 1, 2]) stream.write(frame(word));
    await until(() => texts.some((text) => text.final === "amber kettle" && text.partial === "orbit"), "live text");
    const done = Date.now();
    const text = await stream.end();
    const doneToText = Date.now() - done;
    assert.equal(text, "amber kettle orbit");
    assert.deepEqual(mock.controls.filter((c) => c !== "ping"), ["finalize", "end"]);
    assert.ok(doneToText < 500, `Done to text took ${doneToText} ms against the local stand-in`);
    console.log(`# Done-to-text against the local stand-in: ${doneToText} ms`);
    assert.deepEqual(errors, []);
    assert.equal(stream.usage!()!.source, "metered");
    assert.deepEqual(stream.meta, { provider: "soniox", model: "stt-rt-v6" });
  });

  test("the connect handshake isn't metered: the clock starts at the start message", async () => {
    // Soniox bills the stream's duration from the start message (wall time, finalize wait included), not the
    // connection setup before it. A 600 ms handshake must not reach the usage line.
    mock = await startMock({ key: KEY, handshakeMs: 600 });
    const { stream } = await open();
    stream.write(frame(0));
    await stream.end();
    const seconds = stream.usage!()!.seconds;
    assert.ok(seconds < 0.3, `metered ${seconds} s for a stream that opened after a 600 ms handshake`);
  });

  test("per-token language tags: mostly Hebrew reads right to left", async () => {
    mock = await startMock({ key: KEY, hebrewFrom: 100 });
    const { stream, texts } = await open();
    for (const word of [100, 101, 102, 1]) stream.write(frame(word));
    const text = await stream.end();
    assert.ok(text.startsWith(MOCK_HE[0]!));
    assert.equal(texts.at(-1)!.dir, "rtl");
    stream.close();
  });

  test("a drop mid-recording reconnects and loses no word", async () => {
    mock = await startMock({ key: KEY, dropAfterFrames: 2 });
    const { stream, errors } = await open();
    for (const word of [0, 1, 2, 3, 4]) { stream.write(frame(word)); await tick(20); }
    const text = await stream.end();
    assert.equal(text, "amber kettle orbit velvet lantern");
    assert.ok(mock.controls.includes("reconnect"));
    assert.deepEqual(errors, []);
  });

  test("talking on while a reconnect waits for its answer: every word once, in order (#55)", async () => {
    mock = await startMock({ key: KEY, dropAfterFrames: 2, reconnectedMs: 150 });
    const { stream, texts, errors } = await open();
    for (const word of [0, 1]) stream.write(frame(word));
    await until(() => mock!.controls.includes("reconnect"), "reconnect");
    for (const word of [2, 3]) stream.write(frame(word)); // said in the gap
    await until(() => texts.some((text) => text.final.includes("velvet")), "the words said in the gap");
    stream.write(frame(4));
    assert.equal(await stream.end(), "amber kettle orbit velvet lantern");
    assert.deepEqual(mock.heard, [0, 1, 2, 3, 4], "each frame reaches Soniox once");
    assert.deepEqual(errors, []);
  });

  test("Done while a reconnect waits for its answer: one finalize and one end, after all the audio", async () => {
    mock = await startMock({ key: KEY, dropAfterFrames: 2, reconnectedMs: 150 });
    const { stream, errors } = await open();
    for (const word of [0, 1]) stream.write(frame(word));
    await until(() => mock!.controls.includes("reconnect"), "reconnect");
    stream.write(frame(2));
    assert.equal(await stream.end(), "amber kettle orbit");
    assert.deepEqual(mock.controls, ["reconnect", "finalize", "end"]);
    assert.deepEqual(errors, []);
  });

  test("a reconnect that fails is tried again once, not twice at a time", async () => {
    mock = await startMock({ key: KEY, dropAfterFrames: 2, cutReconnects: 1, reconnectedMs: 50 });
    const log: string[] = [];
    const { stream, errors } = await open({ log });
    for (const word of [0, 1]) stream.write(frame(word));
    await until(() => mock!.controls.includes("reconnect"), "reconnect");
    for (const word of [2, 3, 4]) { stream.write(frame(word)); await tick(20); }
    assert.equal(await stream.end(), "amber kettle orbit velvet lantern");
    assert.deepEqual(log, ["soniox: reconnecting", "soniox: reconnecting"], "one attempt that failed, one that worked");
    assert.equal(mock.connections, 3);
    assert.deepEqual(errors, []);
  });

  test("a drop it can't reconnect from is an error for the core's fallback, with the text final so far", async () => {
    mock = await startMock({ key: KEY, dropAfterFrames: 2, noReconnect: true });
    const { stream, texts, errors } = await open();
    for (const word of [0, 1, 2]) { stream.write(frame(word)); await tick(20); }
    await until(() => errors.length === 1, "error");
    const last = texts.at(-1)!;
    assert.equal(last.final, "amber kettle");
    assert.deepEqual(last.finalTokens?.map((token) => token.endMs), [250, 500], "final words with where they end, for stitching");
    stream.close();
  });

  test("pings only during a pause inside a recording", async () => {
    mock = await startMock({ key: KEY });
    const { stream } = await open({ pingMs: 60 });
    for (let i = 0; i < 8; i++) { stream.write(frame(i, 20)); await tick(20); }
    assert.equal(mock.controls.filter((c) => c === "ping").length, 0, "no ping while audio flows");
    await tick(200);
    assert.ok(mock.controls.filter((c) => c === "ping").length >= 1, "pings in the pause");
    await stream.end();
    const pings = mock.controls.filter((c) => c === "ping").length;
    await tick(200);
    assert.equal(mock.controls.filter((c) => c === "ping").length, pings, "none after the stream ends");
  });

  test("a wrong key: the provider's error, never the key", async () => {
    mock = await startMock({ key: "snx-the-right-one" });
    const provider = sonioxProvider({ url: mock.url });
    const bad = await provider.check!(KEY);
    assert.equal(bad.ok, false);
    assert.equal(bad.refused, true, "Soniox said the key is wrong: it isn't saved");
    assert.match(bad.message, /Incorrect API key provided/);
    assert.ok(!bad.message.includes(KEY));
    const errors: Error[] = [];
    const stream = await provider.open({ key: KEY, language: "auto", sampleRate: 16_000, onText: () => undefined, onError: (error) => errors.push(error) });
    await until(() => errors.length === 1, "error");
    assert.ok(!errors[0]!.message.includes(KEY));
    stream.close();
  });

  test("the key check sends only a moment of silence and says the key works", async () => {
    mock = await startMock({ key: KEY });
    const provider = sonioxProvider({ url: mock.url });
    assert.deepEqual(await provider.check!(KEY), { ok: true, message: "Key works." });
    assert.ok(mock.audioFrames <= 1, "at most one short silent frame");
    assert.deepEqual(mock.controls, ["end"]);
  });

  // 12-16, beta.7: Soniox answered the old no-audio check with "No audio received.", which the check read as a failure,
  // though the key had passed auth. Only an auth reply means a bad key; anything else past auth means it works.
  test("the key check reads each of Soniox's replies: past auth is a working key, only 401/403 refuse it", async () => {
    const cases: { reply: { code: number; type: string; message: string }; ok: boolean; refused?: boolean; at: "start" | "end" }[] = [
      { reply: RECORDED.NO_AUDIO, ok: true, at: "end" },
      { reply: { code: 403, type: "forbidden", message: "Forbidden (invented mock text)." }, ok: false, refused: true, at: "start" },
      { reply: { code: 402, type: "payment_required", message: "Add credit (invented mock text)." }, ok: false, at: "start" },
      { reply: { code: 429, type: "rate_limited", message: "Too many requests (invented mock text)." }, ok: false, at: "start" },
      { reply: { code: 503, type: "unavailable", message: "Try again later (invented mock text)." }, ok: false, at: "start" },
    ];
    for (const item of cases) {
      await mock?.close();
      mock = await startMock({ key: KEY, ...(item.at === "start" ? { startReply: item.reply } : { endReply: item.reply }) });
      const result = await sonioxProvider({ url: mock.url }).check!(KEY);
      assert.equal(result.ok, item.ok, `${item.reply.code}: ${result.message}`);
      assert.equal(Boolean(result.refused), Boolean(item.refused), `${item.reply.code} refused`);
      if (item.ok) assert.equal(result.message, "Key works.");
      else assert.match(result.message, /^Soniox: /);
      assert.ok(!result.message.includes(KEY));
    }
  });


  test("logs never carry the key, audio or words", async () => {
    mock = await startMock({ key: KEY, dropAfterFrames: 1, noReconnect: true });
    const log: string[] = [];
    const { stream, errors } = await open({ log });
    stream.write(frame(0));
    stream.write(frame(1));
    await until(() => errors.length === 1, "error");
    stream.close();
    const all = log.join("\n");
    for (const secret of [KEY, "amber", "kettle"]) assert.ok(!all.includes(secret), `log has ${secret}`);
  });

  test("the mixed Hebrew + English numbers are kept as data and gate nothing", async () => {
    const { SONIOX } = await import("../server/soniox.ts");
    const { passesMixedCheck } = await import("../server/dictation-core/catalog.ts");
    assert.deepEqual(SONIOX.checks.map((check) => check.set), ["mid-sentence", "joined"]);
    assert.equal(passesMixedCheck([...SONIOX.checks]), false, "they don't pass the bar; a saved key still makes it the default (tests/cloud-service.test.ts)");
  });
});
