import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { ownLine, type LineElement } from "../client/setup-line.ts";

// A stand-in for the few DOM fields ownLine reads and writes.
type Fake = LineElement & { css: { display: string; flexDirection: string } };
function el(css: Partial<Fake["css"]> = {}, children: Fake[] = []): Fake {
  const node: Fake = { parentElement: null, childElementCount: children.length, style: {}, css: { display: "flex", flexDirection: "column", ...css } };
  for (const child of children) child.parentElement = node;
  return node;
}
const computed = (node: LineElement) => (node as Fake).css;

describe("New workspace: the bar gets a line of its own, right above the box", () => {
  test("a row of setup fields wraps, and the bar takes a whole line after them", () => {
    const root = el();
    const wrapper = el({}, [root]); // Paseo's wrapper around a plugin item: one child, climbed past
    const fields = el({ flexDirection: "row" }, [el(), el(), wrapper, el()]);
    const undo = ownLine(root, computed);
    assert.equal(fields.style.flexWrap, "wrap");
    assert.equal(wrapper.style.flexBasis, "100%", "the whole line: never beside the project, host or directory");
    assert.equal(wrapper.style.order, "999", "last, so it sits right above the box like in a chat");
    undo();
    assert.equal(fields.style.flexWrap, "");
    assert.equal(wrapper.style.flexBasis, "");
    assert.equal(wrapper.style.order, "");
  });

  test("stacked fields (phones): it only moves last, its height untouched", () => {
    const root = el();
    const fields = el({ flexDirection: "column" }, [el(), root, el()]);
    const undo = ownLine(root, computed);
    assert.equal(root.style.order, "999");
    assert.equal(root.style.flexBasis, undefined, "a column's flex-basis is height");
    assert.equal(fields.style.flexWrap, undefined);
    undo();
    assert.equal(root.style.order, "");
  });

  test("keeps Paseo's own styles and gives them back", () => {
    const root = el();
    const fields = el({ flexDirection: "row" }, [el(), root]);
    fields.style.flexWrap = "nowrap";
    root.style.order = "2";
    const undo = ownLine(root, computed);
    undo();
    assert.equal(fields.style.flexWrap, "nowrap");
    assert.equal(root.style.order, "2");
  });

  test("Paseo's display: contents wrapper is skipped: the styles go on the box the row lays out", () => {
    // Paseo wraps each New workspace item in an element with display: contents. Order and flex-basis
    // on it do nothing, so the bar sat before "What to launch" instead of last (12-16 render).
    const root = el();
    const wrapper = el({ display: "contents" }, [root]);
    const fields = el({ flexDirection: "row" }, [el(), el(), wrapper, el(), el()]);
    const undo = ownLine(root, computed);
    assert.equal(fields.style.flexWrap, "wrap");
    assert.equal(root.style.order, "999");
    assert.equal(root.style.flexBasis, "100%");
    assert.equal(wrapper.style.order, undefined);
    undo();
    assert.equal(root.style.order, "");
  });

  test("no fields container found: nothing changes", () => {
    const root = el();
    el({ display: "block" }, [root]);
    const undo = ownLine(root, computed);
    assert.deepEqual(root.style, {});
    undo();
  });
});
