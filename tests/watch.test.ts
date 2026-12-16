import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { WatchLeases } from "../client/watch.ts";

// One recording, one watch per window. The mic button and the bar both want the recording's events; if both
// subscribed, every event arrived twice (a Send once also put the text in the box). They share a lease instead:
// the first live claim subscribes, the rest wait, and the next one takes over when it goes.
describe("one watch per recording", () => {
  test("two claims on one recording: one holds it", () => {
    const leases = new WatchLeases();
    const button = leases.claim("rec1");
    const bar = leases.claim("rec1");
    assert.equal(leases.holds(button), true);
    assert.equal(leases.holds(bar), false);
  });

  test("when the holder goes, the next claim takes over; when all go, none holds", () => {
    const leases = new WatchLeases();
    const bar = leases.claim("rec1");
    const button = leases.claim("rec1");
    bar.release();
    assert.equal(leases.holds(button), true);
    button.release();
    assert.equal(leases.holds(button), false);
    assert.equal(leases.size, 0);
  });

  test("different recordings don't share", () => {
    const leases = new WatchLeases();
    const a = leases.claim("rec1");
    const b = leases.claim("rec2");
    assert.equal(leases.holds(a), true);
    assert.equal(leases.holds(b), true);
  });

  test("a change of holder is announced; releasing twice is harmless", () => {
    const leases = new WatchLeases();
    let changes = 0;
    const stop = leases.subscribe(() => changes++);
    const first = leases.claim("rec1");
    const second = leases.claim("rec1");
    const before = changes;
    first.release();
    first.release();
    assert.ok(changes > before, "the waiting claim hears it now holds the watch");
    assert.equal(leases.holds(second), true);
    stop();
  });

  test("mic.tsx subscribes to a recording's events in one place only", async () => {
    const source = await readFile(join(new URL("..", import.meta.url).pathname, "client/mic.tsx"), "utf8");
    assert.equal(source.match(/<Watch\b/g)?.length ?? 0, 1, "only SharedWatch renders <Watch>");
    assert.match(source, /function SharedWatch\([\s\S]*?<Watch\b/, "and it is inside SharedWatch");
  });
});
