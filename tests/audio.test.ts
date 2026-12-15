import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { ChunkCutter, floatToPcm16, isSilent, pcm16ToWav, resampleTo16k, SAMPLE_RATE } from "../shared/audio.ts";

const tone = (seconds: number, amplitude: number, rate = SAMPLE_RATE) => {
  const out = new Float32Array(Math.round(seconds * rate));
  for (let i = 0; i < out.length; i++) out[i] = amplitude * Math.sin((2 * Math.PI * 220 * i) / rate);
  return out;
};
const silence = (seconds: number, rate = SAMPLE_RATE) => new Float32Array(Math.round(seconds * rate));
const join = (...parts: Float32Array[]) => {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

describe("audio", () => {
  test("silence is silent, speech isn't", () => {
    const bytes = (f: Float32Array) => new Uint8Array(floatToPcm16(f).buffer);
    assert.equal(isSilent(new Uint8Array(32_000)), true, "digital silence");
    const hiss = new Float32Array(16_000).map((_, i) => (i % 2 ? 0.003 : -0.003));
    assert.equal(isSilent(bytes(hiss)), true, "a quiet room");
    const speech = new Float32Array(16_000);
    speech.set(tone(0.2, 0.05), 8_000);
    assert.equal(isSilent(bytes(speech)), false, "a short quiet word in the middle");
  });

  test("resamples 48 kHz to 16 kHz with the right length", () => {
    const out = resampleTo16k(tone(1, 0.5, 48_000), 48_000);
    assert.equal(out.length, 16_000);
    assert.ok(Math.max(...out.slice(0, 2000)) > 0.3, "keeps the signal");
  });

  test("passes 16 kHz through unchanged", () => {
    const input = tone(0.1, 0.5);
    assert.equal(resampleTo16k(input, 16_000), input);
  });

  test("float to PCM16 clamps", () => {
    const pcm = floatToPcm16(new Float32Array([0, 1, -1, 2, -2, 0.5]));
    assert.deepEqual([...pcm], [0, 32767, -32768, 32767, -32768, 16384]);
  });

  test("a WAV header describes 16 kHz mono PCM16", () => {
    const pcm = new Uint8Array(3200);
    const wav = pcm16ToWav(pcm);
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    assert.equal(new TextDecoder().decode(wav.slice(0, 4)), "RIFF");
    assert.equal(new TextDecoder().decode(wav.slice(8, 12)), "WAVE");
    assert.equal(view.getUint16(22, true), 1, "mono");
    assert.equal(view.getUint32(24, true), 16_000);
    assert.equal(view.getUint16(34, true), 16);
    assert.equal(view.getUint32(40, true), 3200);
    assert.equal(wav.length, 44 + 3200);
  });

  test("cuts a chunk at a pause between 6 and 10 seconds", () => {
    const cutter = new ChunkCutter();
    const chunks = [...cutter.push(join(tone(7, 0.4), silence(0.5), tone(3, 0.4)))];
    assert.equal(chunks.length, 1);
    const seconds = chunks[0].length / SAMPLE_RATE;
    assert.ok(seconds > 7 && seconds < 7.6, `cut in the pause, got ${seconds}`);
    const rest = cutter.flush();
    assert.ok(rest && rest.length / SAMPLE_RATE > 2.9);
  });

  test("a word's fading end stays with the word, so what's left after it is silent", () => {
    // The sample clip's last word fades over 0.6 s (100 ms windows at RMS 0.013, 0.010, then under 0.006) before digital
    // silence. Cut at the first quiet window, the next part held 50 ms of that fade: not silent, and Whisper made up
    // text for it ("Thank you.", "… … …").
    const cutter = new ChunkCutter();
    const fade = join(tone(0.1, 0.018), tone(0.1, 0.0147), tone(0.3, 0.005));
    const chunks = [...cutter.push(join(tone(7, 0.4), fade, silence(2)))];
    assert.equal(chunks.length, 1);
    const rest = cutter.flush()!;
    assert.equal(isSilent(new Uint8Array(floatToPcm16(rest).buffer)), true, "only silence after the cut");
  });

  test("cuts at 10 seconds when nobody pauses", () => {
    const cutter = new ChunkCutter();
    const chunks = [...cutter.push(tone(25, 0.4))];
    assert.deepEqual(chunks.map((c) => c.length / SAMPLE_RATE), [10, 10]);
    assert.equal(cutter.flush()!.length / SAMPLE_RATE, 5);
  });

  test("never cuts before 6 seconds, even at a pause", () => {
    const cutter = new ChunkCutter();
    const chunks = [...cutter.push(join(tone(2, 0.4), silence(1), tone(2, 0.4)))];
    assert.equal(chunks.length, 0);
    assert.equal(cutter.flush()!.length / SAMPLE_RATE, 5);
  });

  test("flush of nothing is null", () => {
    assert.equal(new ChunkCutter().flush(), null);
  });

  test("small pushes add up to the same cuts", () => {
    const cutter = new ChunkCutter();
    const input = tone(21, 0.4);
    const out: Float32Array[] = [];
    for (let i = 0; i < input.length; i += 4096) out.push(...cutter.push(input.subarray(i, i + 4096)));
    assert.deepEqual(out.map((c) => c.length / SAMPLE_RATE), [10, 10]);
  });
});
