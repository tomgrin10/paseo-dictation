import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { ownRow, railRoom, type RailElement } from "../client/rail.ts";

// Stand-ins for the few DOM fields rail.ts reads.
type Css = { maxWidth: string; overflowX: string; columnGap: string; display: string };
type Fake = RailElement & { css: Css };
function el(width: number, css: Partial<Css> = {}, children: Fake[] = []): Fake {
  const node: Fake = { parentElement: null, children, clientWidth: width, width, style: {}, css: { maxWidth: "none", overflowX: "visible", columnGap: "normal", display: "flex", ...css } };
  for (const child of children) child.parentElement = node;
  return node;
}
const computed = (node: RailElement) => (node as Fake).css;

/**
 * Paseo 0.21's composer track (ComposerTrackBar), as the DOM has it: the rail's viewport (max-width: the content
 * width) > the ScrollView (overflow-x auto) > its content container (one child) > the track row (gap 4px) > one
 * display: contents wrapper per item: Paseo's subagent pills ("2 working", "3 waiting"), then plugin items.
 */
function paseoTrack(rail: number, pills: number[]) {
  const bar = el(rail);
  const box = el(rail, {}, [bar]);
  const mine = el(0, { display: "contents" }, [box]);
  const row = el(rail, { columnGap: "4px" }, [...pills.map((w) => el(0, { display: "contents" }, [el(w)])), mine]);
  const scroller = el(rail, { overflowX: "auto", maxWidth: "100%" }, [el(rail, {}, [row])]);
  const viewport = el(rail, { maxWidth: `${rail}px` }, [scroller]);
  return { bar, box, mine, row, scroller, viewport };
}

describe("the live bar in Paseo's pill track", () => {
  for (const pills of [[], [96, 104], [96, 104, 88, 120, 92]]) {
    test(`with ${pills.length} Paseo pills the bar is as wide as the composer, never wider`, () => {
      const { bar } = paseoTrack(820, pills);
      assert.equal(railRoom(bar, computed), 820);
    });
  }

  test("beside Paseo's pills the bar takes a row of its own, last, and gives the row back after", () => {
    // 12-16 (beta.9): "2 working" and "3 waiting" sat left of the bar in the same row; the bar ran past the composer.
    const { bar, box, row } = paseoTrack(820, [96, 104]);
    const undo = ownRow(bar, computed, 820);
    assert.equal(row.style.flexWrap, "wrap");
    assert.equal(row.style.width, "820px");
    // The wrapper is display: contents (no box); the box under it is the flex item.
    assert.equal(box.style.flexBasis, "100%");
    assert.equal(box.style.order, "999");
    undo();
    assert.equal(row.style.flexWrap, "");
    assert.equal(row.style.width, "");
    assert.equal(box.style.flexBasis, "");
    assert.equal(box.style.order, "");
  });

  test("alone in the track: nothing to move", () => {
    const { bar, row, box } = paseoTrack(700, []);
    ownRow(bar, computed, 700)();
    assert.equal(row.style.flexWrap, undefined);
    assert.equal(box.style.flexBasis, undefined);
  });

  test("no track: the nearest max-width ancestor, as before", () => {
    const bar = el(500);
    el(640, { maxWidth: "640px" }, [el(500, {}, [bar])]);
    assert.equal(railRoom(bar, computed), 640);
  });

  test("no rail at all: null (the caller uses the window)", () => {
    const bar = el(500);
    el(500, {}, [bar]);
    assert.equal(railRoom(bar, computed), null);
  });
});
