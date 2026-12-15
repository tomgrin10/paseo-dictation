import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { DictationSession, type SessionApi } from "../client/session.ts";
import type { RecordingSummary } from "../shared/contracts.ts";

const summary = (id: string, patch: Partial<RecordingSummary> = {}): RecordingSummary => ({ id, createdAt: 1, state: "recording", text: "", seconds: 0, pending: 0, source: "composer", ...patch });
const wait = () => new Promise((resolve) => setTimeout(resolve, 5));
async function until(check: () => boolean) { for (let i = 0; i < 300; i++) { if (check()) return; await wait(); } throw new Error("timed out"); }

function harness(options: { chunkFailures?: number; micError?: Error; insert?: boolean; queue?: boolean; ids?: string[] } = {}) {
  const calls: string[] = [];
  const sent: number[] = [];
  const mirrored = new Set<string>();
  let failures = options.chunkFailures ?? 0;
  let feed: ((samples: Float32Array, rate: number) => void) | null = null;
  let micOpen = false;
  const inserted: string[] = [];
  const api: SessionApi = {
    async start({ id }) { calls.push("start"); return summary(id); },
    async chunk({ seq }) { if (failures > 0) { failures--; throw new Error("offline"); } sent.push(seq); calls.push(`chunk ${seq}`); return { seq }; },
    async finish({ id, total, intent, target }) { calls.push(`finish ${total}${intent ? ` ${intent} ${target}` : ""}${options.queue ? ` ${id}` : ""}`); return summary(id, { state: "transcribing", pending: 1 }); },
    async cancel({ id }) { calls.push("cancel"); return summary(id, { state: "cancelled" }); },
    async retry({ id }) { calls.push("retry"); return summary(id, { state: "transcribing" }); },
    async inserted({ id }) { calls.push("inserted"); return summary(id, { state: "done" }); },
    async warm() { return { ok: true, problem: null }; },
  };
  const session = new DictationSession({
    api,
    host: "dev-box",
    newId: () => options.ids?.shift() ?? "rec123456",
    queue: options.queue,
    uploadBackoffMs: () => 1,
    async openMic(onAudio) {
      if (options.micError) throw options.micError;
      feed = onAudio;
      micOpen = true;
      return { stop() { micOpen = false; } };
    },
    mirror: { async put(chunk) { mirrored.add(`${chunk.id}/${chunk.seq}`); }, async drop(chunk) { mirrored.delete(`${chunk.id}/${chunk.seq}`); } },
    insert(text) { inserted.push(text); return options.insert ?? true; },
  });
  const speak = (seconds: number, rate = 48_000) => {
    const samples = new Float32Array(rate * seconds);
    for (let i = 0; i < samples.length; i++) samples[i] = 0.3 * Math.sin(i / 7);
    for (let i = 0; i < samples.length; i += 4096) feed!(samples.subarray(i, i + 4096), rate);
  };
  return { session, calls, sent, mirrored, inserted, speak, micOpen: () => micOpen };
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
});
