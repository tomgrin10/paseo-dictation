import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { createDictationCore, type DictationCore } from "../server/dictation-core/index.ts";
import { endpointPort, EndpointError, parseMultipart, startEndpoint, wavToPcm16k, type Endpoint } from "../server/endpoint.ts";

const KEY = "k".repeat(64);

/** A 24 kHz mono 16-bit WAV like the one Paseo's daemon sends: a tone, so it isn't skipped as silence. */
function wav24k(seconds: number, freq = 440): Buffer {
  const rate = 24_000;
  const frames = Math.round(rate * seconds);
  const out = Buffer.alloc(44 + frames * 2);
  out.write("RIFF", 0); out.writeUInt32LE(36 + frames * 2, 4); out.write("WAVE", 8);
  out.write("fmt ", 12); out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24); out.writeUInt32LE(rate * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34);
  out.write("data", 36); out.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) out.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 8000), 44 + i * 2);
  return out;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function post(port: number, audio: Buffer, key = KEY) {
  const form = new FormData();
  form.set("file", new Blob([audio], { type: "audio/wav" }), "audio.wav");
  form.set("model", "whisper-turbo");
  form.set("response_format", "json");
  return fetch(`http://127.0.0.1:${port}/v1/audio/transcriptions`, { method: "POST", body: form, headers: { authorization: `Bearer ${key}` } });
}

describe("local transcription endpoint", () => {
  let dir: string;
  let core: DictationCore;
  let endpoint: Endpoint;
  let port: number;
  let calls = 0;
  let gate: Promise<void> = Promise.resolve();
  let problem: string | null = null;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "dictation-endpoint-"));
    core = createDictationCore({ root: dir, engine: { transcribe: async (pcm) => { calls++; await gate; return `words(${pcm.byteLength})`; } }, backoffMs: () => 1 });
    await core.ready();
    port = await freePort();
    endpoint = await startEndpoint({ core, key: KEY, port, problem: async () => problem });
  });
  after(async () => {
    await endpoint.close();
    await core.close();
    await rm(dir, { recursive: true, force: true });
  });

  test("answers like OpenAI with the text, and the audio is saved as a recording first", async () => {
    const res = await post(port, wav24k(2));
    assert.equal(res.status, 200);
    const body = await res.json() as { text: string };
    // 2 s at 24 kHz becomes 2 s at 16 kHz: 64 000 bytes of PCM16.
    assert.equal(body.text, "words(64000)");
    const rec = core.list().find((r) => r.source === "paseo");
    assert.ok(rec, "a recording from Paseo is listed");
    assert.equal(rec.state, "done");
    assert.ok(rec.insertedAt, "its 24 h clock starts once the text is handed to Paseo");
    assert.equal((await core.wav(rec.id)).byteLength, 44 + 64_000);
  });

  test("recordings from Paseo never join the composer's delivery queue, even failed and retried", async () => {
    let fail = true;
    const failing = createDictationCore({ root: join(dir, "failing"), engine: { transcribe: async () => { if (fail) throw new Error("engine down"); return "late"; } }, backoffMs: () => 1, maxAttempts: 1 });
    await failing.ready();
    const failPort = await freePort();
    const ep = await startEndpoint({ core: failing, key: KEY, port: failPort, problem: async () => null });
    try {
      assert.equal((await post(failPort, wav24k(1, 450))).status, 500);
      const rec = failing.list()[0];
      assert.equal(rec.state, "failed");
      assert.deepEqual(failing.queue(), []);
      fail = false;
      await failing.retry(rec.id);
      for (let i = 0; i < 200 && failing.get(rec.id)?.state !== "done"; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(failing.get(rec.id)?.text, "late");
      assert.deepEqual(failing.queue(), []);
    } finally {
      await ep.close();
      await failing.close();
    }
  });

  test("a segment up to 28 s goes to the engine whole, as Paseo cut it", async () => {
    const res = await post(port, wav24k(15, 330));
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { text: string }).text, "words(480000)");
  });

  test("a segment too long for one Whisper window is cut into parts and the text joined in order", async () => {
    const res = await post(port, wav24k(40, 300));
    const body = await res.json() as { text: string };
    assert.equal(res.status, 200);
    assert.ok(body.text.split(" ").length >= 2, body.text);
  });

  test("the same audio sent twice (the SDK's retry) is transcribed once", async () => {
    let open!: () => void;
    gate = new Promise((resolve) => { open = resolve; });
    const before = calls;
    const audio = wav24k(1, 520);
    const first = post(port, audio);
    const second = post(port, audio);
    await new Promise((r) => setTimeout(r, 50));
    open();
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual(await a.json(), await b.json());
    assert.equal(calls - before, 1);
    assert.equal(core.list().filter((r) => r.source === "paseo").length, 4);
    gate = Promise.resolve();
  });

  test("fails fast with 503 when the engine can't run, and queues nothing", async () => {
    problem = "No local speech model is downloaded.";
    const count = core.list().length;
    const started = Date.now();
    const res = await post(port, wav24k(1, 610));
    assert.equal(res.status, 503);
    assert.match(((await res.json()) as { error: { message: string } }).error.message, /No local speech model/);
    assert.ok(Date.now() - started < 1000);
    assert.equal(core.list().length, count);
    problem = null;
  });

  test("refuses a wrong key and other paths", async () => {
    assert.equal((await post(port, wav24k(1), "nope")).status, 401);
    assert.equal((await fetch(`http://127.0.0.1:${port}/v1/models`)).status, 404);
  });

  test("a taken port is a clear error", async () => {
    await assert.rejects(startEndpoint({ core, key: KEY, port, problem: async () => null }), (error: Error) => error instanceof EndpointError && /Port \d+ on this host is taken/.test(error.message));
  });

  test("works with the OpenAI SDK Paseo's daemon uses (when OPENAI_SDK_PATH points at it)", { skip: !process.env.OPENAI_SDK_PATH }, async () => {
    const { OpenAI, toFile } = await import(process.env.OPENAI_SDK_PATH!) as typeof import("openai");
    const client = new OpenAI({ apiKey: KEY, baseURL: endpoint.baseUrl });
    const result = await client.audio.transcriptions.create({ file: await toFile(wav24k(1, 700), "audio.wav"), model: "whisper-turbo", response_format: "json", language: "en" });
    assert.equal(result.text, "words(32000)");
  });
});

describe("endpoint helpers", () => {
  test("the port defaults to 6790 and rejects nonsense", () => {
    assert.equal(endpointPort({}), 6790);
    assert.equal(endpointPort({ PASEO_DICTATION_PORT: "7001" }), 7001);
    assert.throws(() => endpointPort({ PASEO_DICTATION_PORT: "80" }));
  });

  test("stereo WAV is mixed to mono and resampled", () => {
    const rate = 48_000;
    const frames = 4800;
    const out = Buffer.alloc(44 + frames * 4);
    out.write("RIFF", 0); out.write("WAVE", 8); out.write("fmt ", 12); out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(2, 22);
    out.writeUInt32LE(rate, 24); out.writeUInt16LE(16, 34); out.write("data", 36); out.writeUInt32LE(frames * 4, 40);
    assert.equal(wavToPcm16k(out).byteLength, 1600 * 2);
    assert.throws(() => wavToPcm16k(Buffer.from("not a wav")));
  });

  test("multipart fields and files", () => {
    const body = Buffer.from('--b\r\nContent-Disposition: form-data; name="model"\r\n\r\nx\r\n--b\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\nContent-Type: audio/wav\r\n\r\n\x01\x02\r\n--b--\r\n', "latin1");
    const form = parseMultipart(body, "multipart/form-data; boundary=b");
    assert.equal(form.fields.get("model"), "x");
    assert.deepEqual([...form.files.get("file")!], [1, 2]);
  });
});
