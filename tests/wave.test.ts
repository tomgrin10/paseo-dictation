import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { HISTORY, barHeights, doneFraction, pushLevel, queuedWords, shape, type QueuedItem } from "../client/wave.ts";

describe("the live meter", () => {
  test("keeps the last HISTORY levels, newest last", () => {
    let levels: number[] = [];
    for (let i = 0; i < HISTORY + 5; i++) levels = pushLevel(levels, i / 100);
    assert.equal(levels.length, HISTORY);
    assert.equal(levels.at(-1), (HISTORY + 4) / 100);
    assert.equal(levels[0], 5 / 100);
  });

  test("silence is flat, speech is tall, nothing goes past 1", () => {
    assert.equal(shape(0), 0);
    assert.equal(shape(0.01), 0, "room noise stays flat");
    assert.ok(shape(0.2) > 0.4, "normal speech reads clearly");
    assert.equal(shape(5), 1);
    assert.ok(shape(0.3) > shape(0.2));
  });

  test("bars are right-aligned: a fresh recording fills in from the right", () => {
    const bars = barHeights([0.5, 0.5], 6, 2, 20);
    assert.equal(bars.length, 6);
    assert.deepEqual(bars.slice(0, 4), [2, 2, 2, 2]);
    assert.ok(bars[5] > 2 && bars[5] <= 20);
  });

  test("more history than bars shows the newest", () => {
    const bars = barHeights([1, 1, 1, 0, 0], 2, 2, 20);
    assert.deepEqual(bars, [2, 2]);
  });

  test("transcribing progress is parts done over parts, never a guess", () => {
    assert.equal(doneFraction(0, 0), 0);
    assert.equal(doneFraction(4, 4), 0);
    assert.equal(doneFraction(4, 1), 0.75);
    assert.equal(doneFraction(4, 0), 1);
    assert.equal(doneFraction(2, 5), 0, "uploads can count past the parts");
  });
});

describe("queued lines", () => {
  const item = (patch: Partial<QueuedItem>): QueuedItem => ({ id: "q1", state: "waiting", parts: 2, pending: 2, text: "", intent: "send", deliverable: false, ...patch });
  test("say where they are in plain words", () => {
    assert.equal(queuedWords(item({})), "Waiting");
    assert.equal(queuedWords(item({ state: "transcribing" })), "Transcribing");
    assert.equal(queuedWords(item({ state: "transcribing", text: "ship the fix" })), "ship the fix");
    assert.equal(queuedWords(item({ state: "failed", text: "half" })), "Couldn't transcribe");
  });
  test("say the cloud engine fell back only when it did, until the local text arrives", () => {
    const note = "The cloud engine didn't answer, so the local model is transcribing it.";
    assert.equal(queuedWords(item({ state: "transcribing", note })), note);
    assert.equal(queuedWords(item({ state: "transcribing", note, text: "ship the fix" })), "ship the fix");
  });
  test("a ready one behind another says it waits its turn", () => {
    assert.equal(queuedWords(item({ state: "ready", text: "done text" })), "Sends after the one before");
    assert.equal(queuedWords(item({ state: "ready", intent: "edit", text: "done text" })), "Goes in after the one before");
    assert.equal(queuedWords(item({ state: "ready", deliverable: true, text: "done text" })), "done text");
  });
});
