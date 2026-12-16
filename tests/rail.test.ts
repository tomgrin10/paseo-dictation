import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { railRoom, type RailElement } from "../client/rail.ts";

// Stand-ins for the few DOM fields railRoom reads.
type Css = { maxWidth: string; overflowX: string; columnGap: string };
type Fake = RailElement & { css: Css };
function el(width: number, css: Partial<Css> = {}, children: Fake[] = []): Fake {
  const node: Fake = { parentElement: null, children, clientWidth: width, width, css: { maxWidth: "none", overflowX: "visible", columnGap: "normal", ...css } };
  for (const child of children) child.parentElement = node;
  return node;
}
const computed = (node: RailElement) => (node as Fake).css;

describe("the bar's room in Paseo's pill rail", () => {
  test("beside a pill in the scrolling track (which has max-width 100%), the pill and gap come off", () => {
    // Paseo 0.21: rail (max-width 820px) > track (overflow-x auto, max-width 100%) > content-sized pill wrappers.
    const bar = el(820);
    const mine = el(820, {}, [el(820, {}, [bar])]);
    const pill = el(75);
    const track = el(820, { overflowX: "auto", maxWidth: "100%", columnGap: "8px" }, [pill, mine]);
    el(820, { maxWidth: "820px" }, [track]);
    assert.equal(railRoom(bar, computed), 820 - 75 - 8);
  });

  test("alone in the track: the whole track", () => {
    const bar = el(600);
    const track = el(700, { overflowX: "auto", maxWidth: "100%" }, [el(600, {}, [bar])]);
    el(700, { maxWidth: "700px" }, [track]);
    assert.equal(railRoom(bar, computed), 700);
  });

  test("a display: contents pill wrapper is measured by what it holds", () => {
    const bar = el(600);
    const pill = el(0, {}, [el(90)]);
    const track = el(700, { overflowX: "auto", maxWidth: "100%" }, [pill, el(600, {}, [bar])]);
    assert.equal(railRoom(bar, computed), 610);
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
