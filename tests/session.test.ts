import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { DictationSession, type SessionApi } from "../client/session.ts";
import type { RecordingSummary } from "../shared/contracts.ts";

const summary = (id: string, patch: Partial<RecordingSummary> = {}): RecordingSummary => ({ id, createdAt: 1, state: "recording", text: "", seconds: 0, pending: 0, source: "composer", ...patch });
const wait = () => new Promise((resolve) => setTimeout(resolve, 5));
async function until(check: () => boolean) { for (let i = 0; i < 300; i++) { if (check()) return; await wait(); } throw new Error("timed out"); }

function harness(options: { chunkFailures?: number; micError?: Error; insert?: boolean; queue?: boolean | ((id: string) => boolean); ids?: string[] } = {}) {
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


  test("queue mode, a recording on this Mac: the session waits for its text and puts it in the box itself", async () => {
    // Until the Mac copy's line is watched (rendezvous v2), its recordings take the direct path; a host one still
    // goes to the line. Nothing is left stranded in Settings.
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
