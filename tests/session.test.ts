import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { DictationSession, HEAD, LEASE_MS, TAIL, type SessionApi, type StoredChunk } from "../client/session.ts";
import type { RecordingSummary } from "../shared/contracts.ts";

const summary = (id: string, patch: Partial<RecordingSummary> = {}): RecordingSummary => ({ id, createdAt: 1, state: "recording", text: "", seconds: 0, pending: 0, source: "composer", ...patch });
const wait = () => new Promise((resolve) => setTimeout(resolve, 5));
async function until(check: () => boolean) { for (let i = 0; i < 300; i++) { if (check()) return; await wait(); } throw new Error("timed out"); }

function harness(options: { finishFailures?: number; stored?: StoredChunk[]; chunkFailures?: number; micError?: Error; insert?: boolean; silentAfterMs?: number; now?: () => number; queue?: boolean | ((id: string) => boolean); ids?: string[]; endTarget?: string; putFails?: (chunk: StoredChunk) => boolean; putDelay?: (chunk: StoredChunk) => Promise<void>; leaseMs?: number } = {}) {
  const calls: string[] = [];
  /** This session's own recordings (logged without their id); parts left by an earlier page show theirs. */
  const own = (id: string) => id === "rec123456" || (options.ids ?? []).includes(id);
  const sent: number[] = [];
  const mirrored = new Set<string>();
  let failures = options.chunkFailures ?? 0;
  let finishFailures = options.finishFailures ?? 0;
  const stored = new Map<string, StoredChunk>((options.stored ?? []).map((chunk) => [`${chunk.id}/${chunk.seq}`, chunk]));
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
    endTarget: () => options.endTarget ?? null,
    uploadBackoffMs: () => 1,
    ...(options.silentAfterMs ? { silentAfterMs: options.silentAfterMs } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.leaseMs ? { leaseMs: options.leaseMs } : {}),
    async openMic(onAudio, _onLevel, onEnded) {
      if (options.micError) throw options.micError;
      feed = onAudio;
      end = onEnded;
      micOpen = true;
      return { stop() { micOpen = false; } };
    },
    mirror: {
      // `mirrored` counts audio parts; `stored` also holds each recording's HEAD record (its part count, its lease) and TAIL.
      async put(chunk) {
        if (options.putFails?.(chunk)) return false;
        await options.putDelay?.(chunk);
        if (chunk.seq >= 0) mirrored.add(`${chunk.id}/${chunk.seq}`);
        stored.set(`${chunk.id}/${chunk.seq}`, chunk);
      },
      async drop(chunk) { mirrored.delete(`${chunk.id}/${chunk.seq}`); stored.delete(`${chunk.id}/${chunk.seq}`); },
      async pending(host) { return [...stored.values()].filter((chunk) => chunk.host === host); },
    },
    insert(text) { inserted.push(text); return options.insert ?? true; },
  });
  const speak = (seconds: number, rate = 48_000) => {
    const samples = new Float32Array(rate * seconds);
    for (let i = 0; i < samples.length; i++) samples[i] = 0.3 * Math.sin(i / 7);
    for (let i = 0; i < samples.length; i += 4096) feed!(samples.subarray(i, i + 4096), rate);
  };
  const online = () => { failures = 0; finishFailures = 0; };
  return { session, calls, sent, mirrored, stored, inserted, speak, online, micOpen: () => micOpen, feed: (samples: Float32Array, rate: number) => feed!(samples, rate), endMic: (problem: string | null) => end!(problem) };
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


  test("queue mode, a recording on this Mac: the session waits for its text and puts it in the box itself", async () => {
    // The direct path, for a copy without a line (the bar queues every recording since rendezvous v2,
    // tests/merged.test.ts). Nothing is left stranded in Settings.
    const onMac = new Set(["recMac0001"]);
    const h = harness({ queue: (id) => !onMac.has(id), ids: ["recMac0001", "recHost001"] });
    await h.session.start();
    h.speak(3);
    const stopped = h.session.stop({ intent: "edit", target: "agent:dev-box:a1" });
    await stopped;
    assert.equal(h.session.state.phase, "transcribing", "it waits for the text, like before the queue");
    await h.session.start();
    assert.equal(h.session.state.id, "recMac0001", "a new start waits until this text is in, so it can't be stranded");
    h.session.apply({ id: "recMac0001", state: "done", text: "from the Mac", pending: 0 });
    assert.deepEqual(h.inserted, ["from the Mac"]);
    assert.equal(h.session.state.phase, "idle");
    await h.session.start();
    h.speak(3);
    await h.session.stop({ intent: "edit", target: "agent:dev-box:a1" });
    assert.equal(h.session.state.phase, "idle", "a host recording still goes to the line");
    assert.deepEqual(h.inserted, ["from the Mac"]);
  });

  test("queue mode, a recording on this Mac with Send: it's sent, not dropped in the box", async () => {
    const sent: string[] = [];
    const h = harness({ queue: () => false });
    await h.session.start();
    h.speak(3);
    await h.session.stop({ intent: "send", target: "agent:dev-box:a1", send: async (text) => { sent.push(text); return { sent: true }; } });
    h.session.apply({ id: "rec123456", state: "done", text: "send me", pending: 0 });
    await until(() => sent.length === 1);
    assert.deepEqual(sent, ["send me"]);
    assert.deepEqual(h.inserted, []);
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

  test("Send: the text goes to the agent instead of the box", async () => {
    const h = harness();
    const sent: string[] = [];
    await h.session.start();
    h.speak(2);
    await h.session.stop({ send: async (text) => { sent.push(text); return { sent: true }; } });
    assert.equal(h.session.state.sending, true, "the bar says it will send");
    h.session.apply({ id: "rec123456", state: "done", text: " ship it ", pending: 0 });
    await until(() => h.session.state.phase === "idle");
    assert.deepEqual(sent, ["ship it"]);
    assert.deepEqual(h.inserted, [], "nothing is left in the box");
    await until(() => h.calls.includes("inserted"));
  });

  test("Send: a second copy of the done event while the send is on its way never puts the text in the box", async () => {
    // Two watches can deliver the same event (the mic button's and the bar's); the send takes a moment.
    const h = harness();
    const sent: string[] = [];
    let release = () => {};
    await h.session.start();
    h.speak(2);
    await h.session.stop({ send: (text) => new Promise((resolve) => { sent.push(text); release = () => resolve({ sent: true }); }) });
    const done = { id: "rec123456", state: "done" as const, text: "ship it", pending: 0 };
    h.session.apply(done);
    h.session.apply(done);
    release();
    await until(() => h.session.state.phase === "idle");
    h.session.apply(done);
    assert.deepEqual(sent, ["ship it"], "sent once");
    assert.deepEqual(h.inserted, [], "nothing lands in the box");
  });

  test("Send while parts are still transcribing: one click, it sends when the text is ready", async () => {
    const h = harness();
    const sent: string[] = [];
    await h.session.start();
    h.speak(23);
    await until(() => h.sent.length === 2);
    await h.session.stop({ send: async (text) => { sent.push(text); return { sent: true }; } });
    assert.equal(h.session.state.phase, "transcribing");
    assert.equal(h.session.state.sending, true);
    h.session.apply({ id: "rec123456", state: "transcribing", text: "first part", pending: 2 });
    h.session.apply({ id: "rec123456", state: "transcribing", text: "first part second part", pending: 1 });
    assert.deepEqual(sent, [], "nothing goes before the last part");
    assert.equal(h.session.state.sending, true, "still set to send");
    h.session.apply({ id: "rec123456", state: "done", text: "first part second part third part", pending: 0 });
    await until(() => h.session.state.phase === "idle");
    assert.deepEqual(sent, ["first part second part third part"]);
    assert.deepEqual(h.inserted, []);
  });

  test("Pencil (no send) puts the text in the box to edit", async () => {
    const h = harness();
    await h.session.start();
    h.speak(2);
    await h.session.stop();
    assert.equal(h.session.state.sending, false);
    h.session.apply({ id: "rec123456", state: "done", text: "edit me first", pending: 0 });
    assert.deepEqual(h.inserted, ["edit me first"]);
    assert.equal(h.session.state.phase, "idle");
  });

  test("a box with attachments: Send puts the text in the box with them and says why, never sends without them", async () => {
    const h = harness();
    await h.session.start();
    h.speak(2);
    await h.session.stop({ send: async () => ({ sent: false, why: "Your attachments can't be sent from here. Press Enter to send." }) });
    h.session.apply({ id: "rec123456", state: "done", text: "look at this screenshot", pending: 0 });
    await until(() => h.session.state.phase === "done");
    assert.deepEqual(h.inserted, ["look at this screenshot"]);
    assert.equal(h.session.state.message, "Your attachments can't be sent from here. Press Enter to send.");
    assert.equal(h.session.state.sendFailed, false, "a notice, not an error");
    await until(() => h.calls.includes("inserted"));
    h.session.dismiss();
    assert.equal(h.session.state.phase, "idle");
  });

  test("a send that fails puts the text in the box and says so", async () => {
    const h = harness();
    await h.session.start();
    h.speak(2);
    await h.session.stop({ send: async () => { throw new Error("The agent is gone."); } });
    h.session.apply({ id: "rec123456", state: "done", text: "never lost", pending: 0 });
    await until(() => h.session.state.phase === "error");
    assert.deepEqual(h.inserted, ["never lost"], "the text lands in the box instead");
    assert.match(h.session.state.message!, /Couldn't send.*agent is gone.*in the message box/);
    await until(() => h.calls.includes("inserted"));
  });

  test("Retry after a failed send-on-done inserts to edit, it never sends on its own", async () => {
    const h = harness();
    const sent: string[] = [];
    await h.session.start();
    h.speak(2);
    await h.session.stop({ send: async (text) => { sent.push(text); return { sent: true }; } });
    h.session.apply({ id: "rec123456", state: "failed", text: "", pending: 0, error: "The speech engine stopped." });
    await h.session.retry();
    h.session.apply({ id: "rec123456", state: "done", text: "after retry", pending: 0 });
    assert.deepEqual(sent, []);
    assert.deepEqual(h.inserted, ["after retry"]);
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

    test("queue mode: the text goes to the box it started from, to edit, never sent", async () => {
      const h = harness({ queue: true, endTarget: "agent:dev-box:a1" });
      await h.session.start();
      h.speak(3);
      h.endMic("The recording stopped when the screen locked. What you said is kept.");
      await until(() => h.calls.some((call) => call.startsWith("finish")));
      assert.ok(h.calls.includes("finish 1 edit agent:dev-box:a1 rec123456"), h.calls.join(" | "));
      assert.match(h.session.state.ended ?? "", /screen locked/, "the note stays on the idle bar");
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
      const target = "agent:dev-box:agent-1";
      const h = harness({ stored: [part("old1", 1, { target, since: 5 }), part("old1", 0, { target, since: 5 }), part("other-host", 0, { host: "laptop" })] });
      await h.session.recover();
      // Finished into the line as "edit" to the chat it came from: the line puts the text in that box.
      assert.deepEqual(h.calls, ["start old1", "chunk old1 0", "chunk old1 1", `finish 2 edit ${target}`]);
      assert.deepEqual([...h.stored.keys()], ["other-host/0"], "another host's parts stay for that host");
      assert.deepEqual(h.session.state.local, []);
      // Its text goes after what the box holds (the restored draft), not at the cursor (the start, after a reload).
      assert.equal(h.session.fromEarlierPage("old1"), true);
      assert.equal(h.session.fromEarlierPage("other-host"), false);
    });

    test("a recording made on this page is not from an earlier one", async () => {
      const h = harness({ chunkFailures: 1000 });
      await h.session.start();
      assert.equal(h.session.fromEarlierPage("rec123456"), false);
      await h.session.cancel();
    });

    test("while the host is unreachable they stay listed as on this device, and nothing is dropped", async () => {
      const h = harness({ chunkFailures: 3, stored: [part("old2", 0, { since: 7 })] });
      const seen: number[] = [];
      h.session.subscribe(() => seen.push(h.session.state.local.length));
      await h.session.recover();
      assert.ok(seen.includes(1), "listed while it was only here");
      assert.deepEqual(h.session.state.local, []);
      assert.ok(h.calls.includes("finish 1"), "no target: it waits in Settings");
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
      const h = harness({ chunkFailures: 1000, endTarget: "agent:dev-box:agent-7" });
      await h.session.start();
      h.speak(11);
      await until(() => h.mirrored.size === 1);
      assert.equal(h.stored.get("rec123456/0")?.target, "agent:dev-box:agent-7");
      await h.session.cancel();
    });

    // every-part-is-kept-until-the-host-has-it (AGENTS.md, "Never lose audio"): the four ways a part could slip
    // through (CodeRabbit on Follow-up's copy of this recorder, 2026-12-16).
    test("every part reaches this device while the host is unreachable, the hiding page's tail included", async () => {
      const h = harness({ chunkFailures: 1000 });
      await h.session.start();
      h.speak(11);
      await until(() => h.mirrored.has("rec123456/0"));
      h.speak(4);
      h.session.persist();
      // It used to wait for part 0's upload, which never got there: the tail stayed only in memory.
      await until(() => h.mirrored.has("rec123456/1"));
      await h.session.cancel();
    });

    test("a part this device couldn't keep is unsaved until the host has it, never 'saved on this device'", async () => {
      const h = harness({ chunkFailures: 3, putFails: (chunk) => chunk.seq === 0 });
      await h.session.start();
      const seen: boolean[] = [];
      h.session.subscribe(() => seen.push(h.session.state.unsaved));
      h.speak(11);
      await until(() => h.sent.length === 1);
      assert.ok(seen.includes(true), "said unsaved while only in memory and the host unreachable");
      assert.equal(h.session.state.unsaved, false, "and not once the host has it");
      await h.session.cancel();
    });

    test("Cancel while a write is under way: nothing of the recording stays on this device", async () => {
      const slow = () => new Promise<void>((resolve) => setTimeout(resolve, 30));
      const h = harness({ chunkFailures: 1000, putDelay: (chunk) => chunk.seq === 1 ? slow() : Promise.resolve() });
      await h.session.start();
      h.speak(22);
      await until(() => h.mirrored.has("rec123456/0"));
      await h.session.cancel();
      for (let i = 0; i < 20; i++) await wait();
      assert.deepEqual([...h.stored.keys()].filter((key) => key.startsWith("rec123456/")), [], "a queued part never lands after Cancel");
      await h.session.recover();
      assert.ok(!h.calls.some((call) => call.startsWith("chunk") && call !== "chunk 0"), "so a reload sends nothing of it");
    });

    test("a drop between the last part and finish: a reload still finishes it, with the right total", async () => {
      const h = harness({ finishFailures: 30 });
      await h.session.start();
      h.speak(11);
      const stopping = h.session.stop();
      await until(() => h.calls.includes("finish failed"));
      // The page goes away here: every part is on the host (and dropped from this device), finish never got there.
      // (Its lease has run out by the time the page reloads.)
      const reload = harness({ stored: [...h.stored.values()], now: () => Date.now() + LEASE_MS + 1 });
      await reload.session.recover();
      assert.deepEqual(reload.calls, ["start", "finish 2"], "the host has the parts; the head says there were two");
      assert.equal(reload.stored.size, 0, "and nothing stays once the host accepted finish");
      await stopping;
    });

    // recovery-never-takes-a-live-recording: one IndexedDB, two tabs.
    test("a recording live in another tab is left to it until its lease runs out", async () => {
      let clock = 1_000_000;
      const recording = harness({ chunkFailures: 1000, now: () => clock });
      await recording.session.start();
      recording.speak(11);
      await until(() => recording.mirrored.has("rec123456/0"));
      const other = harness({ stored: [...recording.stored.values()], ids: ["recZ00001"], now: () => clock });
      await other.session.recover();
      assert.deepEqual(other.calls, [], "the other tab sends nothing of a recording that's still live");
      clock += LEASE_MS + 1;
      const later = harness({ stored: [...recording.stored.values()], ids: ["recZ00001"], now: () => clock });
      await later.session.recover();
      assert.ok(later.calls.includes("chunk 0") && later.calls.some((call) => call.startsWith("finish")), "once the lease ran out (that tab is gone), it's recovered");
      await recording.session.cancel();
    });

    // a-crash-loses-seconds-not-a-part: no page hide, no persist().
    test("a crash before the first cut loses seconds, not the part: the tail written while recording is recovered", async () => {
      let clock = 1_000_000;
      const h = harness({ chunkFailures: 1000, now: () => clock });
      await h.session.start();
      for (let s = 0; s < 4; s++) { clock += 1_000; h.speak(1); }
      await until(() => h.stored.has(`rec123456/${TAIL}`));
      assert.equal(h.mirrored.size, 0, "no part was cut yet");
      // The page dies here (no pagehide): a reload past the lease finds the tail and sends it as part 0.
      const reload = harness({ stored: [...h.stored.values()], now: () => clock + LEASE_MS + 1 });
      await reload.session.recover();
      assert.deepEqual(reload.calls, ["start", "chunk 0", "finish 1"]);
      assert.equal(reload.stored.size, 0);
      await h.session.cancel();
    });

    test("a tail a part already took is never sent twice", async () => {
      let clock = 1_000_000;
      const h = harness({ chunkFailures: 1000, now: () => clock });
      await h.session.start();
      for (let s = 0; s < 4; s++) { clock += 1_000; h.speak(1); }
      await until(() => h.stored.has(`rec123456/${TAIL}`));
      h.speak(8);
      await until(() => h.mirrored.has("rec123456/0"));
      const reload = harness({ stored: [...h.stored.values()], now: () => clock + LEASE_MS + 1 });
      await reload.session.recover();
      assert.equal(reload.calls.filter((call) => call.startsWith("chunk")).length, 1, "part 0 only: the stale tail's audio is in it");
      await h.session.cancel();
    });

    // Review follow-ups (CodeRabbit on Follow-up's copy): each one a way this device's copy could be wrong.
    test("a start that fails, or a mic that ends before any sound, leaves no record on this device to hold a lease", async () => {
      const failed = harness({ micError: new Error("Permission denied") });
      await failed.session.start();
      assert.equal(failed.session.state.phase, "error");
      await until(() => failed.stored.size === 0);
      for (let i = 0; i < 10; i++) await wait();
      assert.equal(failed.stored.size, 0, "and no heartbeat writes it back");
      const quiet = harness();
      await quiet.session.start();
      quiet.endMic(null);
      assert.equal(quiet.session.state.phase, "error");
      await until(() => quiet.stored.size === 0);
    });

    test("a tail this device couldn't write is unsaved too, never 'saved on this device'", async () => {
      let clock = 1_000_000;
      const h = harness({ chunkFailures: 1000, now: () => clock, putFails: (chunk) => chunk.seq === TAIL });
      await h.session.start();
      for (let s = 0; s < 4; s++) { clock += 1_000; h.speak(1); }
      await until(() => h.session.state.unsaved);
      await h.session.cancel();
    });

    test("a cancelled recording's unsaved part never makes the next recording unsaved", async () => {
      const h = harness({ chunkFailures: 1000, ids: ["recA00001", "recB00001"], putFails: (chunk) => chunk.id === "recA00001" && chunk.seq === 0 });
      await h.session.start();
      h.speak(11);
      await until(() => h.session.state.unsaved);
      await h.session.cancel();
      for (let i = 0; i < 10; i++) await wait();
      h.online();
      await h.session.start();
      h.speak(11);
      await until(() => h.sent.length === 1);
      assert.equal(h.session.state.unsaved, false);
      await h.session.cancel();
    });

    test("a recording skipped for its fresh lease is recovered once the lease runs out, without a reload", async () => {
      const recording = harness({ chunkFailures: 1000, leaseMs: 60 });
      await recording.session.start();
      recording.speak(11);
      await until(() => recording.mirrored.has("rec123456/0"));
      // The tab dies here: what it left stops being renewed.
      const other = harness({ stored: [...recording.stored.values()], ids: ["recZ00001"], leaseMs: 60 });
      await recording.session.cancel();
      await other.session.recover();
      assert.deepEqual(other.calls, [], "still inside the lease: left to its tab");
      await until(() => other.calls.some((call) => call.startsWith("finish")));
    });

    test("a tail keeps its own part number when the stored count fell behind", async () => {
      const id = "recOLD0001";
      const reload = harness({ stored: [
        { host: "dev-box", id, seq: HEAD, pcm: new Uint8Array(0), final: false, parts: 0, alive: 0 },
        { host: "dev-box", id, seq: TAIL, pcm: new Uint8Array(3_200), final: false, at: 1 },
      ] });
      await reload.session.recover();
      assert.deepEqual(reload.calls, [`start ${id}`, `chunk ${id} 1`, "finish 2"], "part 0 is on the host already; the tail is part 1");
    });

    test("an empty record a reload clears goes from the list of recordings on this device", async () => {
      const reload = harness({ stored: [{ host: "dev-box", id: "recOLD0002", seq: HEAD, pcm: new Uint8Array(0), final: false, parts: 0, alive: 0 }] });
      await reload.session.recover();
      assert.deepEqual(reload.session.state.local, []);
      assert.equal(reload.stored.size, 0);
    });

    test("queue mode: Done offline hands it to the line, which keeps asking until the host has it", async () => {
      const h = harness({ queue: true, ids: ["recA00001", "recB00001"], finishFailures: 3 });
      await h.session.start();
      h.speak(3);
      await h.session.stop({ intent: "edit", target: "box-1" });
      await until(() => h.calls.some((call) => call.startsWith("finish 1 edit box-1")));
      assert.equal(h.calls.filter((call) => call === "finish failed").length, 3);
    });

    test("queue mode: Done while the host is unreachable shows it as saved on this device until the host has it", async () => {
      // Phone test A4 (12-16): airplane mode drops Paseo's own connection, so the host's line can't list the recording
      // yet; the session went idle at the hand-off and the bar showed nothing. It stays in `local` (the bar's
      // "Saved on this device" note) until the host accepted finish.
      const h = harness({ queue: true, ids: ["recA00001", "recB00001"], chunkFailures: 1e9, finishFailures: 1e9 });
      await h.session.start();
      h.speak(6);
      const stopped = h.session.stop({ intent: "edit", target: "box-1" });
      try {
        assert.equal(h.session.state.phase, "idle", "the mic is free at once");
        await until(() => h.session.state.offline && h.session.state.local.length > 0);
        assert.deepEqual(h.session.state.local.map((item) => item.id), ["recA00001"]);
        assert.ok(h.session.state.local[0]!.seconds >= 5, "with its length, like the bar showed");
        await h.session.start();
        assert.deepEqual(h.session.state.local.map((item) => item.id), ["recA00001"], "a new recording keeps the note");
        await h.session.cancel();
      } finally {
        // Back online either way, so the hand-off's retries end and the file exits.
        h.online();
        await stopped;
      }
      assert.deepEqual(h.session.state.local, [], "gone once the host has it (its line row takes over)");
      assert.equal(h.session.state.offline, false);
    });

    test("queue mode: Done with the host reachable never flashes the offline note", async () => {
      const h = harness({ queue: true, ids: ["recA00001"] });
      const seen: number[] = [];
      h.session.subscribe(() => seen.push(h.session.state.local.length));
      await h.session.start();
      h.speak(6);
      await h.session.stop({ intent: "edit", target: "box-1" });
      assert.ok(seen.every((count) => count === 0));
    });
  });
});

describe("the live meter in the session", () => {
  test("keeps the mic's real levels, newest last, and starts empty each recording", async () => {
    const levels: Array<(level: number) => void> = [];
    const h = harness();
    // Reach the level callback the session gives the mic.
    const session = h.session as unknown as { deps: { openMic: (a: unknown, l: (level: number) => void) => Promise<unknown> } };
    const open = session.deps.openMic;
    session.deps.openMic = (a, l) => { levels.push(l); return open(a, l); };
    await h.session.start();
    levels[0](0.1);
    levels[0](0.4);
    assert.deepEqual(h.session.state.levels, [0.1, 0.4]);
    assert.equal(h.session.state.level, 0.4);
    await h.session.stop();
    levels[0](0.9);
    assert.deepEqual(h.session.state.levels, [0.1, 0.4], "the meter freezes when the mic stops");
    await h.session.cancel();
    await h.session.start();
    assert.deepEqual(h.session.state.levels, []);
  });

  test("counts the parts it sent, for the transcribing progress", async () => {
    const h = harness();
    await h.session.start();
    h.speak(23);
    await h.session.stop();
    assert.equal(h.session.state.parts, 3);
  });
});
