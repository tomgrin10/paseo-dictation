// The live bar's room in Paseo's composer pill rail. The rail holds a scrolling track (overflow-x auto) whose items are
// content-sized, so a plugin can't fill it with a percentage, and a bar as wide as the whole rail made the track scroll
// and pushed its own buttons past the edge (12-16, beside a "N waiting" pill). The bar takes the track's width less
// the other pills and their gaps. Works on element-shaped objects so it's testable without a DOM (tests/rail.test.ts);
// client/web.ts hands it the real elements.
/** The least room the bar takes, even beside wide pills: on two lines it still fits X, the pencil and Send. */
export const MIN_BAR = 220;

/**
 * The bar's width in the composer's pill rail: the rail less the other pills and their gaps (12-16: beside a
 * "N waiting" pill, a bar as wide as the whole rail made the rail scroll, and X and the pencil sat past its edge).
 */
export function roomForBar({ rail, others, gap }: { rail: number; others: readonly number[]; gap: number }): number {
  const taken = others.reduce((sum, width) => sum + width + gap, 0);
  return Math.max(MIN_BAR, Math.floor(rail - taken));
}

export interface RailElement {
  parentElement: RailElement | null;
  children: ArrayLike<RailElement>;
  clientWidth: number;
}
export type RailCss = (node: RailElement) => { maxWidth: string; overflowX: string; columnGap: string };
export type Measure = (node: RailElement) => number;

const own: Measure = (node) => (node as RailElement & { width?: number }).width ?? 0;

/** The room for the bar holding `node`, or null when it isn't in a rail (the caller falls back to the window). */
export function railRoom(node: RailElement, css: RailCss, measure: Measure = own): number | null {
  // The scrolling track, and the pill (the track's child) that holds this bar.
  let mine = node;
  let track = node.parentElement;
  while (track && !/auto|scroll/.test(css(track).overflowX)) { mine = track; track = track.parentElement; }
  if (track) {
    const others = Array.from(track.children).filter((child) => child !== mine).map((child) => size(child, measure)).filter((w) => w > 0);
    return roomForBar({ rail: track.clientWidth, others, gap: parseFloat(css(track).columnGap) || 0 });
  }
  // No track: the nearest ancestor with a max-width (Paseo's content-width rail).
  let rail = node.parentElement;
  while (rail && css(rail).maxWidth === "none") rail = rail.parentElement;
  return rail ? rail.clientWidth : null;
}

/** A display: contents wrapper has no box of its own: measure what it holds. */
function size(node: RailElement, measure: Measure): number {
  return measure(node) || Array.from(node.children).reduce((sum, child) => sum + size(child, measure), 0);
}

/** The pills next to the bar, to watch for size changes (first box below each wrapper). */
export function railPills(node: RailElement, css: RailCss): RailElement[] {
  let mine = node;
  let track = node.parentElement;
  while (track && !/auto|scroll/.test(css(track).overflowX)) { mine = track; track = track.parentElement; }
  return track ? [track, ...Array.from(track.children).filter((child) => child !== mine)] : [];
}
