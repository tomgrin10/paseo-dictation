import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { Line, type LineDeps } from "../client/line.ts";
import type { QueueItem } from "../shared/contracts.ts";

const item = (id: string, patch: Partial<QueueItem> = {}): QueueItem => ({
  id, state: "ready", seconds: 4, parts: 1, pending: 0, text: `text of ${id}`, intent: "send", target: "agent:dev-box:a1",
  position: 1, deliverable: true, source: "composer", createdAt: 1, ...patch,
});
const wait = () => new Promise((resolve) => setTimeout(resolve, 2));

function deps(patch: Partial<LineDeps> = {}) {
  const calls: string[] = [];
  const d: LineDeps = {
    owner: "win1",
    async claim({ id }) { calls.push(`claim ${id}`); return { ok: true }; },
    async inserted({ id }) { calls.push(`inserted ${id}`); },
    async fallback({ id, reason }) { calls.push(`fallback ${id} ${reason}`); },
    ...patch,
  };
  return { d, calls };
}
const here = (calls: string[], sendResult: "ok" | "attachments" | "throw" = "ok", insert = true) => ({
  target: "agent:dev-box:a1",
  send: async (text: string) => {
    if (sendResult === "throw") throw new Error("The agent is gone.");
    if (sendResult === "attachments") return { sent: false as const, why: "attachments" };
    calls.push(`send ${text}`);
    return { sent: true as const };
  },
  insert: (text: string) => { calls.push(`insert ${text}`); return insert; },
});

describe("the line delivers in order, through the claim", () => {
  test("Send: claim, send, then mark it delivered", async () => {
    const { d, calls } = deps();
    const line = new Line(d);
    line.update([item("r1")], [here(calls)]);
    await wait();
    assert.deepEqual(calls, ["claim r1", "send text of r1", "inserted r1"]);
    assert.equal(line.landed[0]?.kind, "sent");
  });

  test("the pencil: claim, put it in the box, mark it delivered", async () => {
    const { d, calls } = deps();
    const line = new Line(d);
    line.update([item("r1", { intent: "edit" })], [here(calls)]);
    await wait();
    assert.deepEqual(calls, ["claim r1", "insert text of r1", "inserted r1"]);
    assert.equal(line.landed[0]?.kind, "inserted");
  });

  test("the box learns which recording it gets, so one from an earlier page can go at the end", async () => {
    const { d, calls } = deps();
    const line = new Line(d);
    line.update([item("r1", { intent: "edit" })], [{ ...here(calls), insert: (text: string, id: string) => { calls.push(`insert ${id}: ${text}`); return true; } }]);
    await wait();
    assert.deepEqual(calls, ["claim r1", "insert r1: text of r1", "inserted r1"]);
  });

  test("no claim, no delivery: another window has it, or an earlier one goes first", async () => {
    const { d, calls } = deps({ async claim({ id }) { return { ok: false }; } });
    const line = new Line(d);
    line.update([item("r1")], [here(calls)]);
    await wait();
    assert.deepEqual(calls, []);
  });

  test("not deliverable, or not for a box in this window: left alone", async () => {
    const { d, calls } = deps();
    const line = new Line(d);
    line.update([item("r1", { deliverable: false }), item("r2", { target: "agent:dev-box:other" }), item("r3", { state: "transcribing", deliverable: false })], [here(calls)]);
    await wait();
    assert.deepEqual(calls, []);
  });

  test("attachments in the box: the text goes in the box, with the reason stored", async () => {
    const { d, calls } = deps();
    const line = new Line(d);
    line.update([item("r1")], [here(calls, "attachments")]);
    await wait();
    assert.deepEqual(calls, ["claim r1", "fallback r1 attachments", "insert text of r1", "inserted r1"]);
    assert.equal(line.landed[0]?.kind, "attachments");
  });

  test("a send that fails puts the text in the box, never drops it", async () => {
    const { d, calls } = deps();
    const line = new Line(d);
    line.update([item("r1")], [here(calls, "throw")]);
    await wait();
    assert.deepEqual(calls, ["claim r1", "fallback r1 send-failed", "insert text of r1", "inserted r1"]);
    assert.equal(line.landed[0]?.kind, "send-failed");
  });

  test("a box that can't take the text keeps it in the line (Settings has it)", async () => {
    const { d, calls } = deps();
    const line = new Line(d);
    line.update([item("r1", { intent: "edit" })], [here(calls, "ok", false)]);
    await wait();
    assert.deepEqual(calls, ["claim r1", "insert text of r1"]);
    assert.equal(line.landed.length, 0);
  });

  test("each item is delivered once, even when the list repeats", async () => {
    const { d, calls } = deps();
    const line = new Line(d);
    const list = [item("r1")];
    line.update(list, [here(calls)]);
    line.update(list, [here(calls)]);
    await wait();
    line.update(list, [here(calls)]);
    await wait();
    assert.equal(calls.filter((c) => c.startsWith("send")).length, 1);
  });

  test("an empty text is delivered as nothing", async () => {
    const { d, calls } = deps();
    const line = new Line(d);
    line.update([item("r1", { text: "  " })], [here(calls)]);
    await wait();
    assert.deepEqual(calls, ["claim r1", "inserted r1"]);
  });

  test("items for a target are what that box shows, oldest first", () => {
    const { d } = deps();
    const line = new Line(d);
    line.update([item("r2", { position: 2 }), item("r1", { position: 1 }), item("x", { target: "composer:c1" })], []);
    assert.deepEqual(line.itemsFor("agent:dev-box:a1").map((i) => i.id), ["r1", "r2"]);
  });
});

test("a box that shows up later gets what was waiting for it", async () => {
  const { d, calls } = deps();
  const line = new Line(d);
  line.update([item("r1")], []);
  await wait();
  assert.deepEqual(calls, []);
  line.recheck([here(calls)]);
  await wait();
  assert.deepEqual(calls, ["claim r1", "send text of r1", "inserted r1"]);
});
