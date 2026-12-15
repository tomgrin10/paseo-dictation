import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { DictationSession, type SessionApi, type StoredChunk, type Target } from "../client/session.ts";
import type { RecordingSummary } from "../shared/contracts.ts";

const summary = (id: string, patch: Partial<RecordingSummary> = {}): RecordingSummary => ({ id, createdAt: 1, state: "recording", text: "", seconds: 0, pending: 0, source: "composer", ...patch });
const wait = () => new Promise((resolve) => setTimeout(resolve, 5));
async function until(check: () => boolean) { for (let i = 0; i < 300; i++) { if (check()) return; await wait(); } throw new Error("timed out"); }

function harness(options: { finishFailures?: number; stored?: StoredChunk[]; chunkFailures?: number; micError?: Error; insert?: boolean; silentAfterMs?: number; now?: () => number; queue?: boolean; ids?: string[] } = {}) {
  const calls: string[] = [];
  /** This session's own recordings (logged without their id); parts left by an earlier page show theirs. */
  const own = (id: string) => id === "rec123456" || (options.ids ?? []).includes(id);
  const sent: number[] = [];
  const mirrored = new Set<string>();
  let failures = options.chunkFailures ?? 0;
  let finishFailures = options.finishFailures ?? 0;
  const stored = new Map<string, StoredChunk>((options.stored ?? []).map((chunk) => [`${chunk.id}/${chunk.seq}`, chunk]));
  const recovered: [string, Target][] = [];
  let feed: ((samples: Float32Array, rate: number) => void) | null = null;
  let end: ((problem: string | null) => void) | null = null;
  let micOpen = false;
  const inserted: string[] = [];
  const api: SessionApi = {
    async start({ id }) { calls.push(own(id) ? "start" : `start ${id}`); return summary(id); },
    async chunk({ id, seq }) { if (failures > 0) { failures--; throw new Error("offline"); } sent.push(seq); calls.push(`chunk ${own(id) ? "" : `${id} `}${seq}`); return { seq }; },
    async finish({ id, total, intent, target }) { if (finishFailures > 0) { finishFailures--; calls.push("finish failed"); throw new Error("offline"); } calls.push(`finish ${total}${intent ? ` ${intent} ${target}` : ""}${options.queue ? ` ${id}` : ""}`); return summary(id, { state: "transcribing", pending: 1 }); },
    async cancel({ id }) { calls.push("cancel"); return summary(id, { state: "cancelled" }); },
    async retry({ id }) { calls.push(own(id) ? "retry" : `retry ${id}`); return summary(id, { state: "transcribing" }); },
    async inserted({ id }) { calls.push("inserted"); return summary(id, { state: "done" }); },
    async warm() { return { ok: true, problem: null }; },
  };
  const session = new DictationSession({
    api,
    host: "dev-box",
    newId: () => options.ids?.shift() ?? "rec123456",
    queue: options.queue,
    uploadBackoffMs: () => 1,
    ...(options.silentAfterMs ? { silentAfterMs: options.silentAfterMs } : {}),
    ...(options.now ? { now: options.now } : {}),
    async openMic(onAudio, _onLevel, onEnded) {
      if (options.micError) throw options.micError;
      feed = onAudio;
      end = onEnded;
      micOpen = true;
      return { stop() { micOpen = false; } };
    },
    mirror: {
      async put(chunk) { mirrored.add(`${chunk.id}/${chunk.seq}`); stored.set(`${chunk.id}/${chunk.seq}`, chunk); },
      async drop(chunk) { mirrored.delete(`${chunk.id}/${chunk.seq}`); stored.delete(`${chunk.id}/${chunk.seq}`); },
      async pending(host) { return [...stored.values()].filter((chunk) => chunk.host === host); },
    },
    recovered(id, target) { recovered.push([id, target]); },
    insert(text) { inserted.push(text); return options.insert ?? true; },
  });
  const speak = (seconds: number, rate = 48_000) => {
    const samples = new Float32Array(rate * seconds);
    for (let i = 0; i < samples.length; i++) samples[i] = 0.3 * Math.sin(i / 7);
    for (let i = 0; i < samples.length; i += 4096) feed!(samples.subarray(i, i + 4096), rate);
  };
  return { session, calls, sent, mirrored, stored, recovered, inserted, speak, micOpen: () => micOpen, feed: (samples: Float32Array, rate: number) => feed!(samples, rate), endMic: (problem: string | null) => end!(problem) };
}

describe("dictation session", () => {
  test("queue mode: stop hands the recording to the line and the next one starts at once", async () => {
    const h = harness({ queue: true, ids: ["recA00001", "recB00001"], chunkFailures: 2 });
    await h.session.start();
    h.speak(12);
    const stopped = h.session.stop({ intent: "send", target: "agent:dev-box:a1" });
    assert.equal(h.session.state.phase, "idle", "free for the next recording before the first is transcribed");
    await h.session.start();
    assert.equal(h.session.state.phase, "recording");
    assert.equal(h.session.state.id, "recB00001");
    await stopped;
    assert.ok(h.calls.includes("finish 2 send agent:dev-box:a1 recA00001"), "where the text goes is fixed at stop");
    assert.deepEqual(h.sent, [0, 1], "the first's parts kept retrying until the host had them");
    assert.equal(h.mirrored.size, 0);
    assert.deepEqual(h.inserted, [], "the line delivers it (claim), not the session");
  });


  test("record, stop, text in the box", async () => {
    const h = harness();
    await h.session.start();
    assert.equal(h.session.state.phase, "recording");
    h.speak(23);
    await until(() => h.sent.length === 2);
    assert.ok(h.session.state.seconds >= 22 && h.session.state.seconds <= 23, "about 23 s");
    await h.session.stop();
    assert.equal(h.micOpen(), false);
    assert.deepEqual(h.sent, [0, 1, 2], "two 10 s chunks and the rest");
    assert.ok(h.calls.includes("finish 3"));
    assert.equal(h.session.state.phase, "transcribing");
    h.session.apply({ id: "rec123456", state: "transcribing", text: "first part", pending: 1 });
    assert.equal(h.session.state.text, "first part");
    h.session.apply({ id: "rec123456", state: "done", text: "first part second part", pending: 0 });
    assert.deepEqual(h.inserted, ["first part second part"]);
    assert.equal(h.session.state.phase, "idle");
    await until(() => h.calls.includes("inserted"));
  });

  test("uploads retry until the server has them, and the browser copy goes only then", async () => {
    const h = harness({ chunkFailures: 3 });
    await h.session.start();
    h.speak(11);
    await until(() => h.mirrored.size === 1);
    await until(() => h.sent.length === 1);
    await until(() => h.mirrored.size === 0);
    await h.session.stop();
    assert.deepEqual(h.sent, [0, 1]);
  });

  test("live text shows while recording", async () => {
    const h = harness();
    await h.session.start();
    h.session.apply({ id: "rec123456", state: "recording", text: "hello there", pending: 0 });
    assert.equal(h.session.state.text, "hello there");
    assert.equal(h.session.state.phase, "recording");
  });

  test("a failed transcription keeps the recording and Retry asks again", async () => {
    const h = harness();
    await h.session.start();
    h.speak(3);
    await h.session.stop();
    h.session.apply({ id: "rec123456", state: "failed", text: "", pending: 0, error: "The speech engine stopped." });
    assert.equal(h.session.state.phase, "failed");
    assert.match(h.session.state.message!, /engine stopped/);
    await h.session.retry();
    assert.ok(h.calls.includes("retry"));
    assert.equal(h.session.state.phase, "transcribing");
  });

  test("cancel closes the mic and tells the server", async () => {
    const h = harness();
    await h.session.start();
    await h.session.cancel();
    assert.equal(h.micOpen(), false);
    assert.equal(h.session.state.phase, "idle");
    assert.ok(h.calls.includes("cancel"));
  });

  test("a mic error is said plainly", async () => {
    const h = harness({ micError: new Error("No microphone was found.") });
    await h.session.start();
    assert.equal(h.session.state.phase, "error");
    assert.equal(h.session.state.message, "No microphone was found.");
  });

  test("a closed text box keeps the text for Settings", async () => {
    const h = harness({ insert: false });
    await h.session.start();
    h.speak(2);
    await h.session.stop();
    h.session.apply({ id: "rec123456", state: "done", text: "kept for later", pending: 0 });
    assert.equal(h.session.state.phase, "done");
    assert.match(h.session.state.message!, /Settings/);
    assert.ok(!h.calls.includes("inserted"));
  });

  test("events for another recording are ignored", async () => {
    const h = harness();
    await h.session.start();
    h.session.apply({ id: "someone-else", state: "done", text: "not mine", pending: 0 });
    assert.equal(h.session.state.text, "");
  });

  // The mic can end on its own: a phone locks, a call or Siri takes it, a headset goes away, the permission is
  // revoked. The recording stops there, what was said is kept and transcribed, and the bar never says
  // "Listening" over a dead mic.
  describe("the mic can end on its own", () => {
    test("mid-recording: stop, keep and transcribe what was said, and say why", async () => {
      const h = harness();
      await h.session.start();
      h.speak(14);
      h.endMic("The recording stopped when the screen locked. What you said is kept.");
      await until(() => h.calls.some((call) => call.startsWith("finish")));
      assert.equal(h.micOpen(), false);
      assert.deepEqual(h.sent, [0, 1], "the 10 s part and the rest");
      assert.equal(h.session.state.phase, "transcribing");
      assert.match(h.session.state.ended ?? "", /screen locked/);
      h.session.apply({ id: "rec123456", state: "done", text: "what I said", pending: 0 });
      assert.deepEqual(h.inserted, ["what I said"]);
    });

    test("before any audio: an error, not an empty recording", async () => {
      const h = harness();
      await h.session.start();
      h.endMic("Allow the microphone for Paseo in Settings.");
      await until(() => h.session.state.phase === "error");
      assert.equal(h.session.state.message, "Allow the microphone for Paseo in Settings.");
      assert.equal(h.micOpen(), false);
      await until(() => h.calls.includes("cancel"));
    });

    test("a quiet end (the app stopped it) still keeps what was said", async () => {
      const h = harness();
      await h.session.start();
      h.speak(3);
      h.endMic(null);
      await until(() => h.calls.some((call) => call.startsWith("finish")));
      assert.equal(h.session.state.phase, "transcribing");
      assert.ok(h.session.state.ended, "the bar still says it stopped on its own");
    });

    test("an end after Done or cancel changes nothing", async () => {
      const h = harness();
      await h.session.start();
      h.speak(2);
      await h.session.cancel();
      h.endMic("late");
      await wait();
      assert.equal(h.session.state.phase, "idle");
      assert.ok(!h.calls.some((call) => call.startsWith("finish")));
    });

    test("no audio for a while (the page came back with the mic gone quiet): stop and keep", async () => {
      const h = harness({ silentAfterMs: 40 });
      await h.session.start();
      h.speak(3);
      await until(() => h.calls.some((call) => call.startsWith("finish")));
      assert.equal(h.micOpen(), false);
      assert.match(h.session.state.ended ?? "", /stopped/i);
    });

    test("the note stays after the text goes in, until the next start or dismiss", async () => {
      const h = harness();
      await h.session.start();
      h.speak(3);
      h.endMic("The recording stopped when the screen locked or another app took the mic. What you said is kept.");
      await until(() => h.calls.some((call) => call.startsWith("finish")));
      h.session.apply({ id: "rec123456", state: "done", text: "what I said", pending: 0 });
      assert.equal(h.session.state.phase, "idle");
      assert.match(h.session.state.ended ?? "", /screen locked/);
      h.session.dismiss();
      assert.equal(h.session.state.ended, null);
      h.endMic("again");
      await h.session.start();
      assert.equal(h.session.state.ended, null);
    });

    test("a page frozen behind the lock screen gets the full wait after it comes back", async () => {
      let clock = 0;
      const h = harness({ silentAfterMs: 400, now: () => clock });
      await h.session.start();
      h.speak(1);
      clock += 60_000; // an hour-long freeze shows up as one huge jump between two ticks
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(h.session.state.phase, "recording", "not stopped the moment the page wakes");
      h.speak(1); // the mic resumed
      for (let i = 0; i < 10; i++) { clock += 100; await new Promise((resolve) => setTimeout(resolve, 100)); if (h.session.state.phase !== "recording") break; }
      assert.equal(h.session.state.phase, "transcribing", "real silence after waking still stops it");
    });

    test("a long pause (60 s of zero-level samples) keeps recording: only a dead stream stops it", async () => {
      const h = harness({ silentAfterMs: 100 });
      await h.session.start();
      // 60 s of silence at 48 kHz, arriving as a live mic delivers it, over ~600 ms: six times the watchdog's limit.
      const quiet = new Float32Array(4096);
      const blocks = Math.ceil((60 * 48_000) / quiet.length);
      for (let i = 0; i < blocks; i++) {
        h.feed(quiet, 48_000);
        if (i % 12 === 0) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(h.session.state.phase, "recording");
      assert.equal(h.session.state.ended, null);
      assert.ok(h.session.state.seconds >= 59);
      await h.session.cancel();
    });

    test("queue mode: the session is free at once, and the note stays until the next start", async () => {
      const h = harness({ queue: true, ids: ["recA00001", "recB00001"] });
      await h.session.start();
      h.speak(3);
      h.endMic("The recording stopped when the screen locked or another app took the mic. What you said is kept.");
      await until(() => h.calls.some((call) => call.startsWith("finish")));
      assert.equal(h.session.state.phase, "idle");
      assert.match(h.session.state.ended ?? "", /screen locked/);
      await h.session.start();
      assert.equal(h.session.state.ended, null);
      await h.session.cancel();
    });
  });

  // A dropped connection never loses or fails a recording: parts stay on this device until the host has them, a
  // reload sends them on its own, and Done while offline waits instead of failing.
  describe("a dropped connection never loses or fails a recording", () => {
    const part = (id: string, seq: number, extra: Partial<StoredChunk> = {}): StoredChunk => ({ host: "dev-box", id, seq, pcm: new Uint8Array(32_000 * 2), final: false, ...extra });

    test("offline shows while uploads fail and clears when one gets there", async () => {
      const h = harness({ chunkFailures: 2 });
      await h.session.start();
      const seen: boolean[] = [];
      h.session.subscribe(() => seen.push(h.session.state.offline));
      h.speak(11);
      await until(() => h.sent.length === 1);
      assert.ok(seen.includes(true), "said offline while failing");
      assert.equal(h.session.state.offline, false);
    });

    test("Done while offline keeps transcribing and asks again, never failed", async () => {
      const h = harness({ finishFailures: 3 });
      await h.session.start();
      h.speak(3);
      await h.session.stop();
      assert.equal(h.calls.filter((call) => call === "finish failed").length, 3);
      assert.ok(h.calls.includes("finish 1"));
      assert.equal(h.session.state.phase, "transcribing");
      assert.equal(h.session.state.offline, false);
    });

    test("parts left by an earlier page go to the host in order, then transcribe, then reach their box", async () => {
      const target = { agentId: "agent-1" };
      const h = harness({ stored: [part("old1", 1, { target, since: 5 }), part("old1", 0, { target, since: 5 }), part("other-host", 0, { host: "laptop" })] });
      await h.session.recover();
      assert.deepEqual(h.calls, ["start old1", "chunk old1 0", "chunk old1 1", "retry old1"]);
      assert.deepEqual(h.recovered, [["old1", target]]);
      assert.deepEqual([...h.stored.keys()], ["other-host/0"], "another host's parts stay for that host");
      assert.deepEqual(h.session.state.local, []);
    });

    test("while the host is unreachable they stay listed as on this device, and nothing is dropped", async () => {
      const h = harness({ chunkFailures: 3, stored: [part("old2", 0, { since: 7 })] });
      const seen: number[] = [];
      h.session.subscribe(() => seen.push(h.session.state.local.length));
      await h.session.recover();
      assert.ok(seen.includes(1), "listed while it was only here");
      assert.deepEqual(h.session.state.local, []);
      assert.ok(h.calls.includes("retry old2"));
    });

    test("the live recording's own parts are left to its own uploads", async () => {
      const h = harness({ chunkFailures: 1000 });
      await h.session.start();
      h.speak(11);
      await until(() => h.mirrored.size === 1);
      const recovering = h.session.recover();
      await wait();
      assert.ok(!h.calls.some((call) => call.startsWith("retry")));
      await h.session.cancel();
      await recovering;
    });

    test("cancel drops this device's copies, so a reload never sends it again", async () => {
      const h = harness({ chunkFailures: 1000 });
      await h.session.start();
      h.speak(11);
      await until(() => h.mirrored.size === 1);
      await h.session.cancel();
      await h.session.recover();
      assert.equal(h.stored.size, 0);
      assert.ok(!h.calls.some((call) => call.startsWith("retry")));
    });

    test("when the page may freeze, what's only in memory becomes a stored part", async () => {
      const h = harness({ chunkFailures: 1000 });
      await h.session.start();
      h.speak(4);
      assert.equal(h.mirrored.size, 0, "under a part's length: only in memory");
      h.session.persist();
      await until(() => h.mirrored.size === 1);
      assert.equal(h.stored.get("rec123456/0")?.final, false);
      await h.session.cancel();
    });

    test("the box a recording came from is stored with every part", async () => {
      const h = harness({ chunkFailures: 1000 });
      await h.session.start({ target: { agentId: "agent-7" } });
      h.speak(11);
      await until(() => h.mirrored.size === 1);
      assert.deepEqual(h.stored.get("rec123456/0")?.target, { agentId: "agent-7" });
      await h.session.cancel();
    });

    test("queue mode: Done offline hands it to the line, which keeps asking until the host has it", async () => {
      const h = harness({ queue: true, ids: ["recA00001", "recB00001"], finishFailures: 3 });
      await h.session.start();
      h.speak(3);
      await h.session.stop({ intent: "edit", target: "box-1" });
      await until(() => h.calls.some((call) => call.startsWith("finish 1 edit box-1")));
      assert.equal(h.calls.filter((call) => call === "finish failed").length, 3);
    });
  });
});
