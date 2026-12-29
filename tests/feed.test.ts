import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import { HostFeed, type FeedEvent } from "../client/feed.ts";
import type { DictationSettings, QueueItem } from "../shared/contracts.ts";

const settings = (model: string) => ({ model }) as unknown as DictationSettings;
const item = (id: string) => ({ id }) as QueueItem;
const soon = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** A stand-in for the client's subscribe: every watch opened, and what the test makes the server do with it. */
function paseo(ready: () => Promise<void> = async () => undefined) {
  const watches: { event: (event: FeedEvent) => void; closed: (error?: Error) => void; open: boolean }[] = [];
  const feed = new HostFeed((_contract, _input, onEvent, options) => {
    const watch = { event: onEvent, closed: (error?: Error) => { watch.open = false; options.onClosed?.({ ...(error ? { error } : {}) }); }, open: true };
    watches.push(watch);
    const release = () => { watch.open = false; };
    return Object.assign(release, { ready: ready(), release: async () => release() });
  }, { lingerMs: 5, retryMs: () => 5 });
  return { feed, watches };
}

describe("one watch per host in a window", () => {
  test("many mics share it, and it closes only after the last one is gone", async () => {
    const { feed, watches } = paseo();
    const mics = [feed.retain(), feed.retain(), feed.retain()];
    assert.equal(watches.length, 1);
    mics[0]!();
    mics[0]!();
    mics[1]!();
    await soon(15);
    assert.equal(watches[0]!.open, true, "one mic is still up");
    mics[2]!();
    await soon(15);
    assert.equal(watches[0]!.open, false);
    assert.equal(watches.length, 1);
  });

  test("moving to another chat keeps it: the old mic goes before the new one is up", async () => {
    const { feed, watches } = paseo();
    const leave = feed.retain();
    leave();
    feed.retain();
    await soon(15);
    assert.equal(watches.length, 1);
    assert.equal(watches[0]!.open, true);
  });

  test("the line and the settings arrive on it; a line change alone leaves the settings", () => {
    const { feed, watches } = paseo();
    const lines: string[][] = [];
    let drawn = 0;
    feed.subscribe(() => { drawn++; });
    feed.attach({ setHost: (items) => { lines.push(items.map((one) => one.id)); } });
    feed.retain();
    watches[0]!.event({ items: [item("a")], settings: settings("one") });
    watches[0]!.event({ items: [] });
    assert.deepEqual(lines, [["a"], []]);
    assert.equal(feed.settings?.model, "one");
    assert.equal(drawn, 1);
  });

  test("a mic that comes later gets the line already there, once", () => {
    const { feed, watches } = paseo();
    feed.retain();
    watches[0]!.event({ items: [item("a")] });
    const lines: string[][] = [];
    const line = { setHost: (items: readonly QueueItem[]) => { lines.push(items.map((one) => one.id)); } };
    feed.attach(line);
    feed.attach(line);
    assert.deepEqual(lines, [["a"]]);
  });
});

describe("a watch that ends", () => {
  test("is opened again; the last settings stay, with the reason until the next answer", async () => {
    const { feed, watches } = paseo();
    feed.retain();
    watches[0]!.event({ items: [], settings: settings("one") });
    watches[0]!.closed(new Error("the plugin stopped"));
    assert.equal(feed.settings?.model, "one");
    assert.match(feed.error ?? "", /stopped/);
    await soon(15);
    assert.equal(watches.length, 2);
    watches[1]!.event({ items: [], settings: settings("two") });
    assert.equal(feed.settings?.model, "two");
    assert.equal(feed.error, null);
    watches[0]!.event({ items: [], settings: settings("late") });
    assert.equal(feed.settings?.model, "two", "nothing from the old one");
  });

  test("a refused one is tried again too", async () => {
    let refuse = true;
    const { feed, watches } = paseo(async () => { if (refuse) throw new Error("not yet"); });
    feed.retain();
    await soon(1);
    assert.match(feed.error ?? "", /not yet/);
    refuse = false;
    await soon(20);
    assert.equal(watches.length, 2);
  });

  test("isn't opened again when nobody reads it, or once the plugin unloads", async () => {
    const { feed, watches } = paseo();
    const leave = feed.retain();
    leave();
    watches[0]!.closed();
    await soon(15);
    assert.equal(watches.length, 1);
    feed.retain();
    assert.equal(watches.length, 2);
    feed.stop();
    assert.equal(watches[1]!.open, false);
    feed.retain();
    await soon(15);
    assert.equal(watches.length, 2);
  });
});

test("no mic, bar or settings row asks on its own: no timer, no settings or line read", async () => {
  for (const file of ["mic.tsx", "models.tsx", "cloud-key.tsx", "feed.ts", "feed-context.tsx"]) {
    const source = await readFile(new URL(`../client/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /setInterval|settingsGetRpc|queueRpc/, file);
  }
});
