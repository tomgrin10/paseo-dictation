import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { edge, ringOutside } from "../client/edge.ts";

// 12-16: the live bar drew its hairline as a box-shadow ring (0 0 0 1px), which paints OUTSIDE the box. The bar is as
// wide as Paseo's pill track, and the track scrolls (overflow auto) so it clips: the ring lost its left and right 1px.
describe("an edge is drawn inside its box", () => {
  test("ringOutside reads the hard rings a box-shadow paints outside the box", () => {
    assert.equal(ringOutside("0px 0px 0px 1px rgba(0, 0, 0, 0.09), 0px 4px 12px -2px rgba(0, 0, 0, 0.06)"), 1);
    assert.equal(ringOutside("rgba(0, 0, 0, 0.09) 0px 0px 0px 2px"), 2);
    assert.equal(ringOutside("inset 0px 0px 0px 1px red"), 0);
    assert.equal(ringOutside("0px 4px 12px -2px rgba(0, 0, 0, 0.06)"), 0);
    assert.equal(ringOutside("none"), 0);
    assert.equal(ringOutside(undefined), 0);
  });

  test("edge() is a border inside the box, with only soft shadows left outside", () => {
    const style = edge("rgba(0, 0, 0, 0.09)", "0px 4px 12px -2px rgba(0, 0, 0, 0.06)");
    assert.equal(style.borderWidth, 1);
    assert.equal(style.borderColor, "rgba(0, 0, 0, 0.09)");
    assert.equal(ringOutside(style.boxShadow), 0);
    assert.equal(edge("red").boxShadow, undefined);
  });

  test("no client view draws its hairline as a ring outside its box", () => {
    const dir = new URL("../client/", import.meta.url);
    const offenders: string[] = [];
    for (const file of readdirSync(dir).filter((name) => /\.tsx?$/.test(name) && name !== "edge.ts")) {
      readFileSync(new URL(file, dir), "utf8").split("\n").forEach((line, i) => {
        // A zero-offset, zero-blur, positive-spread shadow that isn't inset: a ring drawn outside the box.
        if (/(?<!inset )\b0(px)? 0(px)? 0(px)? [1-9]\d*(\.\d+)?px/.test(line)) offenders.push(`client/${file}:${i + 1}`);
      });
    }
    assert.deepEqual(offenders, [], "use edge() from client/edge.ts (a border) instead of a box-shadow ring");
  });
});
