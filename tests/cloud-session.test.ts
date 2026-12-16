import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { DictationSession, type SessionApi } from "../client/session.ts";
import type { RecordingSummary } from "../shared/contracts.ts";
import { base64ToBytes, resampleTo16k } from "../shared/audio.ts";

const summary = (id: string, patch: Partial<RecordingSummary> = {}): RecordingSummary => ({ id, createdAt: 1, state: "recording", text: "", seconds: 0, pending: 0, source: "composer", ...patch });
const wait = () => new Promise((resolve) => setTimeout(resolve, 5));
async function until(check: () => boolean) { for (let i = 0; i < 300; i++) { if (check()) return; await wait(); } throw new Error("timed out"); }

function harness(via: "cloud" | undefined, streamFails = false) {
  const streamed: { at: number; samples: number }[] = [];
  const chunks: number[] = [];
  let feed: ((samples: Float32Array, rate: number) => void) | null = null;
  const api: SessionApi = {
    async start({ id }) { return summary(id, via ? { via } : {}); },
    async chunk({ seq }) { chunks.push(seq); return { seq }; },
    async finish({ id }) { return summary(id, { state: "transcribing", pending: 1 }); },
    async cancel({ id }) { return summary(id, { state: "cancelled" }); },
    async retry({ id }) { return summary(id, { state: "transcribing" }); },
    async inserted({ id }) { return summary(id, { state: "done" }); },
    async warm() { return { ok: true, problem: null }; },
    async stream({ at, pcm }) { if (streamFails) throw new Error("offline"); streamed.push({ at, samples: base64ToBytes(pcm).length / 2 }); return { ok: true }; },
  };
  const session = new DictationSession({
    api, host: "dev-box", newId: () => "rec123456", uploadBackoffMs: () => 1,
    async openMic(onAudio) { feed = onAudio; return { stop() {} }; },
    mirror: { async put() {}, async drop() {}, async pending() { return []; } },
    insert() { return true; },
  });
  let heard = 0;
  const speak = (seconds: number, rate = 48_000) => {
    const samples = new Float32Array(rate * seconds);
    for (let i = 0; i < samples.length; i++) samples[i] = 0.3 * Math.sin(i / 7);
    for (let i = 0; i < samples.length; i += 4096) { heard += resampleTo16k(samples.subarray(i, i + 4096), rate).length; feed!(samples.subarray(i, i + 4096), rate); }
  };
  return { session, streamed, chunks, speak, heard: () => heard };
}

describe("live audio for the cloud engine", () => {
  test("a recording the host streams gets its audio live, in order, with no gaps, every sample once", async () => {
    const h = harness("cloud");
    await h.session.start();
    await until(() => h.session.view.phase === "recording");
    h.speak(2);
    await h.session.stop();
    // Every resampled sample, the same count the session heard (resampling rounds per block).
    await until(() => h.streamed.reduce((sum, frame) => sum + frame.samples, 0) === h.heard());
    let at = 0;
    for (const frame of h.streamed) { assert.equal(frame.at, at); at += frame.samples; }
    assert.ok(h.streamed.length >= 4, "sent in small frames while speaking, not at the end");
  });

  test("a local recording sends no live audio", async () => {
    const h = harness(undefined);
    await h.session.start();
    await until(() => h.session.view.phase === "recording");
    h.speak(2);
    await h.session.stop();
    await wait();
    assert.equal(h.streamed.length, 0);
  });

  test("live audio that can't be sent never touches the recording: the parts still go", async () => {
    const h = harness("cloud", true);
    await h.session.start();
    await until(() => h.session.view.phase === "recording");
    h.speak(8);
    await h.session.stop();
    await until(() => h.chunks.length >= 1);
    assert.notEqual(h.session.view.phase, "failed");
  });

  test("the bar hears the fallback note from the host, and only then", async () => {
    const h = harness("cloud");
    await h.session.start();
    await until(() => h.session.view.phase === "recording");
    h.session.apply({ id: "rec123456", state: "recording", text: "amber", pending: 0 });
    assert.equal(h.session.view.fallback, null);
    const note = "The cloud engine didn't answer, so the local model is transcribing it.";
    h.session.apply({ id: "rec123456", state: "recording", text: "", pending: 1, note });
    h.session.apply({ id: "rec123456", state: "recording", text: "", pending: 1, note });
    assert.equal(h.session.view.fallback, note);
    await h.session.cancel();
    assert.equal(h.session.view.fallback, null, "gone with the recording");
  });

  test("the cloud's language tags set which way the live line reads, per recording", async () => {
    const h = harness("cloud");
    await h.session.start();
    await until(() => h.session.view.phase === "recording");
    assert.equal(h.session.view.dir, null);
    h.session.apply({ id: "rec123456", state: "recording", text: "שלום amber", pending: 0, dir: "rtl" });
    assert.equal(h.session.view.dir, "rtl");
    await h.session.cancel();
    assert.equal(h.session.view.dir, null, "the next recording starts with no direction");
  });
});

describe("every cloud call comes from the host", () => {
  test("Auto sends the recording to the host when the host's cloud engine is on, even with a ready Mac copy", async () => {
    const { chooseWhere } = await import("../client/devices.ts");
    const copy = { version: 3, device: { platform: "darwin" }, engine: { status: async () => ({ state: "ready", model: "Whisper Turbo", problem: null }) } } as never;
    const desktop = { serverId: "mac", platform: "darwin" } as never;
    assert.equal((await chooseWhere({ setting: "auto", copy, hostIsThisDevice: false, hostLabel: "dev-box", desktop, hostCloud: true })).where, "host");
    assert.equal((await chooseWhere({ setting: "auto", copy, hostIsThisDevice: false, hostLabel: "dev-box", desktop, hostCloud: false })).where, "device");
    // Chosen explicitly: this Mac, local (the Mac never calls the cloud: it has no key).
    assert.equal((await chooseWhere({ setting: "this-device", copy, hostIsThisDevice: false, hostLabel: "dev-box", desktop, hostCloud: true })).where, "device");
  });
});

describe("live audio through the app's router", () => {
  test("a host recording's live frames reach the host; the router never sends them to this Mac's copy", async () => {
    const { Router } = await import("../client/route.ts");
    const frames: number[] = [];
    const host = {
      async start({ id }: { id: string }) { return summary(id, { via: "cloud" }); },
      async chunk({ seq }: { seq: number }) { return { seq }; },
      async finish({ id }: { id: string }) { return summary(id, { state: "transcribing" }); },
      async cancel({ id }: { id: string }) { return summary(id, { state: "cancelled" }); },
      async retry({ id }: { id: string }) { return summary(id); },
      async inserted({ id }: { id: string }) { return summary(id, { state: "done" }); },
      async warm() { return { ok: true, problem: null }; },
      async wav() { return { wav: "", name: "x.wav" }; },
      async stream({ at }: { at: number }) { frames.push(at); return { ok: true }; },
    };
    const router = new Router({
      host: () => host, hostLabel: () => "dev-box",
      choose: async () => ({ where: "host" as const, copy: null, note: null }),
      isRegistered: () => false, onCopiesChange: () => () => undefined, emit: () => undefined,
    });
    let feed: ((samples: Float32Array, rate: number) => void) | null = null;
    const session = new DictationSession({
      api: router, host: "dev-box", newId: () => "rec123456", uploadBackoffMs: () => 1,
      async openMic(onAudio) { feed = onAudio; return { stop() {} }; },
      mirror: { async put() {}, async drop() {}, async pending() { return []; } },
      insert() { return true; },
    });
    await session.start();
    await until(() => session.view.phase === "recording");
    const samples = new Float32Array(16_000).fill(0.2);
    for (let i = 0; i < samples.length; i += 4000) feed!(samples.subarray(i, i + 4000), 16_000);
    await until(() => frames.length >= 4);
    assert.deepEqual(frames.slice(0, 4), [0, 4000, 8000, 12000]);
    await session.cancel();
  });
});
