import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import type { QueueApi } from "../client/across.ts";
import type { Destination } from "../client/line.ts";
import { MergedLine } from "../client/merged.ts";
import type { QueueItem } from "../shared/contracts.ts";

const BOX = "agent:dev-box:a1";
const item = (id: string, patch: Partial<QueueItem> = {}): QueueItem => ({
  id, state: "ready", seconds: 4, parts: 1, pending: 0, text: `text of ${id}`, intent: "edit", target: BOX,
  position: 1, deliverable: true, source: "composer", createdAt: 1, ...patch,
});
const wait = () => new Promise((resolve) => setTimeout(resolve, 5));

function copy(name: string, calls: string[]): QueueApi {
  const log = (what: string) => async ({ id }: { id: string }) => { calls.push(`${name} ${what} ${id}`); return { ok: true } as never; };
  return { claim: log("claim"), inserted: log("inserted"), fallback: log("fallback"), park: log("park"), cancel: log("cancel"), retry: log("retry") };
}

function setup(options: { device?: boolean } = {}) {
  const calls: string[] = [];
  const host = copy("host", calls);
  const device = options.device === false ? null : copy("mac", calls);
  const box: Destination = { target: BOX, insert: (text) => { calls.push(`insert ${text}`); return true; } };
  const merged = new MergedLine({ owner: "win1", host: () => host, device: () => device, pending: () => [], destinations: () => [box] });
  return { merged, calls };
}

describe("one line across this Mac and the host", () => {
  test("a recording on this Mac reaches the box through the Mac copy's line", async () => {
    const { merged, calls } = setup();
    merged.setDevice([item("mac1", { stampedAt: 10 })]);
    await wait();
    assert.deepEqual(calls, ["mac claim mac1", "insert text of mac1", "mac inserted mac1"]);
  });

  test("a mixed line delivers in the order you spoke, whichever copy holds each", async () => {
    const { merged, calls } = setup();
    merged.setHost([item("host1", { stampedAt: 10, state: "transcribing", deliverable: false })]);
    merged.setDevice([item("mac1", { stampedAt: 20 })]);
    await wait();
    assert.deepEqual(calls, [], "the Mac's text waits behind the host's earlier one for the same box");
    merged.setHost([item("host1", { stampedAt: 10 })]);
    await wait();
    assert.deepEqual(calls, ["host claim host1", "insert text of host1", "host inserted host1"]);
    merged.setHost([]);
    await wait();
    assert.deepEqual(calls.slice(3), ["mac claim mac1", "insert text of mac1", "mac inserted mac1"]);
  });

  test("the rows show both copies in order, each knowing where it runs", () => {
    const { merged } = setup();
    merged.setHost([item("host1", { stampedAt: 20, state: "transcribing", deliverable: false })]);
    merged.setDevice([item("mac1", { stampedAt: 10, state: "transcribing", deliverable: false })]);
    assert.deepEqual(merged.itemsFor(BOX).map((row) => `${row.id}@${row.where}`), ["mac1@device", "host1@host"]);
    assert.equal(merged.mixed(BOX), true);
    merged.setDevice([]);
    assert.equal(merged.mixed(BOX), false);
  });

  test("cancel, retry and dismiss go to the copy that holds the recording", async () => {
    const { merged, calls } = setup();
    merged.setHost([item("host1", { state: "failed", deliverable: false })]);
    merged.setDevice([item("mac1", { state: "transcribing", deliverable: false, stampedAt: 5 })]);
    await merged.cancel("mac1");
    await merged.retry("host1");
    await merged.park("host1");
    assert.deepEqual(calls, ["mac cancel mac1", "host retry host1", "host park host1"]);
  });

  test("when this Mac's copy goes away its rows drop at once", () => {
    const { merged } = setup();
    merged.setDevice([item("mac1", { state: "transcribing", deliverable: false })]);
    assert.equal(merged.itemsFor(BOX).length, 1);
    merged.setDevice(null);
    assert.equal(merged.itemsFor(BOX).length, 0);
  });
});
