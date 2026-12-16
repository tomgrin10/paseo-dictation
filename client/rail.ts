// The live bar in Paseo's composer pill track. Works on element-shaped objects so it's testable without a DOM
// (tests/rail.test.ts); client/web.ts hands it the real elements.
//
// 12-16 (beta.9): Paseo's own subagent pills ("2 working", "3 waiting") sit in the same track row as the bar, one
// level deeper than the scroller's child (scroller > content container > row > a display: contents wrapper per item).
// Sharing that row, the bar either ran past the composer or got squeezed until its words were cut mid-word. So the
// bar never shares the row: while it shows, the row wraps and the bar takes a whole line of its own, last (right
// above the box), as wide as the composer; the pills keep their line above it.

export interface RailElement {
  parentElement: RailElement | null;
  children: ArrayLike<RailElement>;
  clientWidth: number;
  style?: Record<string, string | undefined>;
}
export type RailCss = (node: RailElement) => { maxWidth: string; overflowX: string; columnGap: string; display?: string };

/** The scroller (overflow-x auto/scroll) above `node`, and the path up to it (node first, the scroller's child last). */
function climb(node: RailElement, css: RailCss): { scroller: RailElement | null; path: RailElement[] } {
  const path = [node];
  let scroller = node.parentElement;
  while (scroller && !/auto|scroll/.test(css(scroller).overflowX)) { path.push(scroller); scroller = scroller.parentElement; }
  return { scroller, path };
}

/** The row that holds the bar's item beside other items: the highest element below the scroller with siblings to share. */
function trackRow(node: RailElement, css: RailCss): { row: RailElement; item: RailElement[] } | null {
  const { scroller, path } = climb(node, css);
  if (!scroller) return null;
  for (let i = path.length - 1; i >= 1; i--) {
    if (path[i].children.length > 1) return { row: path[i], item: path.slice(0, i).reverse() };
  }
  return null;
}

/**
 * The bar's width: the composer's, which is the track's viewport (the nearest ancestor above the scroller with a
 * max-width), whatever else is in the track. Null when it isn't in a rail (the caller falls back to the window).
 */
export function railRoom(node: RailElement, css: RailCss): number | null {
  const { rail, scroller } = railOf(node, css);
  if (rail) return Math.floor(rail.clientWidth);
  return scroller ? Math.floor(scroller.clientWidth) : null;
}

/** The scroller above `node` and the rail that bounds it (the nearest ancestor above it with a max-width). */
export function railOf(node: RailElement, css: RailCss): { scroller: RailElement | null; rail: RailElement | null } {
  const { scroller } = climb(node, css);
  let rail = scroller ? scroller.parentElement : node.parentElement;
  while (rail && css(rail).maxWidth === "none") rail = rail.parentElement;
  return { scroller, rail };
}

/**
 * Puts the bar's item on a line of its own in the track row, last, `width` px wide (the row sits in a horizontal
 * scroller, so it needs a definite width to wrap). Nothing to do when the bar is alone. Returns the undo.
 */
export function ownRow(node: RailElement, css: RailCss, width: number): () => void {
  const found = trackRow(node, css);
  if (!found) return () => undefined;
  const { row, item: chain } = found;
  // Paseo wraps each item in a display: contents element; the row lays out the first box below it.
  let item = chain[0];
  for (let i = 1; i < chain.length && css(item).display === "contents"; i++) item = chain[i];
  const undo: Array<() => void> = [];
  const set = (el: RailElement, key: string, value: string) => {
    const style = el.style ?? (el.style = {});
    const before = style[key];
    style[key] = value;
    undo.push(() => { style[key] = before ?? ""; });
  };
  set(row, "flexWrap", "wrap");
  set(row, "width", `${width}px`);
  set(item, "flexBasis", "100%");
  set(item, "maxWidth", "100%");
  set(item, "order", "999");
  return () => { for (const step of undo.reverse()) step(); };
}
