// Paseo's phone app mic (recordAudio, getpaseo/paseo#13375): every way it can end reaches the session.
import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { hostErrorText, MIC_BACKGROUND, openHostMic, type AppStateLike, type HostRecordAudio } from "../client/host-mic.ts";
import { MIC_TAKEN } from "../client/session.ts";

const tick = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeHost() {
  let reject: ((error: unknown) => void) | null = null;
  let resolve: (() => void) | null = null;
  let onPcm: ((pcm: Uint8Array) => void) | null = null;
  let aborted = false;
  const record: HostRecordAudio = (pcm, signal) => new Promise<void>((res, rej) => {
    onPcm = pcm; reject = rej; resolve = res;
    signal.addEventListener("abort", () => { aborted = true; res(); });
  });
  return { record, fail: (reason: string) => reject!({ reason }), finish: () => resolve!(), feed: () => onPcm!(new Uint8Array(3200)), aborted: () => aborted };
}

function fakeAppState() {
  const listeners = new Set<(state: string) => void>();
  const appState: AppStateLike = { addEventListener(_type, listener) { listeners.add(listener); return { remove: () => listeners.delete(listener) }; } };
  return { appState, go: (state: string) => { for (const listener of listeners) listener(state); }, count: () => listeners.size };
}

describe("phone app mic", () => {
  test("a rejection long after start (a call, Siri) ends the recording with plain words", async () => {
    const host = fakeHost();
    const ended: (string | null)[] = [];
    await openHostMic(host.record, null, () => undefined, () => undefined, (problem) => ended.push(problem));
    await tick();
    host.fail("interrupted");
    await tick(5);
    assert.deepEqual(ended, [MIC_TAKEN]);
  });

  test("the permission dialog's No, after start, says how to allow it", async () => {
    const host = fakeHost();
    const ended: (string | null)[] = [];
    await openHostMic(host.record, null, () => undefined, () => undefined, (problem) => ended.push(problem));
    host.fail("permissionDenied");
    await tick(5);
    assert.match(ended[0] ?? "", /Allow it in Settings/);
  });

  test("busy at once is a start error, not an end", async () => {
    const host = fakeHost();
    const record: HostRecordAudio = () => Promise.reject({ reason: "busy" });
    await assert.rejects(openHostMic(record, null, () => undefined, () => undefined, () => assert.fail("no end")), /Paseo's own dictation/);
    void host;
  });

  test("going to the background ends it cleanly and lets go of the mic", async () => {
    const host = fakeHost();
    const app = fakeAppState();
    const ended: (string | null)[] = [];
    await openHostMic(host.record, app.appState, () => undefined, () => undefined, (problem) => ended.push(problem));
    app.go("inactive");
    assert.deepEqual(ended, [], "control center or a notification isn't the background");
    app.go("background");
    assert.deepEqual(ended, [MIC_BACKGROUND]);
    assert.ok(host.aborted());
    assert.equal(app.count(), 0);
  });

  test("our own stop is never reported as an end", async () => {
    const host = fakeHost();
    const app = fakeAppState();
    const ended: (string | null)[] = [];
    const mic = await openHostMic(host.record, app.appState, () => undefined, () => undefined, (problem) => ended.push(problem));
    mic.stop();
    await tick(5);
    app.go("background");
    assert.deepEqual(ended, []);
    assert.equal(app.count(), 0);
  });

  test("native error text never shows; reasons map to plain words", () => {
    assert.doesNotMatch(hostErrorText({ reason: "startFailed", message: "Call to function 'ExpoTwoWayAudio.start' has been rejected" }) ?? "", /ExpoTwoWayAudio/);
    assert.equal(hostErrorText({ reason: "stopped" }), null);
    assert.equal(hostErrorText({ reason: "noMicrophone" }), "No microphone was found.");
  });

  test("audio arrives as 16 kHz floats", async () => {
    const host = fakeHost();
    const rates: number[] = [];
    await openHostMic(host.record, null, (samples, rate) => { rates.push(rate); assert.equal(samples.length, 1600); }, () => undefined, () => undefined);
    host.feed();
    assert.deepEqual(rates, [16_000]);
  });
});
