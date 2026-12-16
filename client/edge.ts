// Hairline edges, drawn inside the box (12-16: the live bar lost 1px at its sides). A box-shadow ring
// (`0 0 0 1px`) paints outside the border box, and the bar is as wide as Paseo's pill track, which scrolls
// (overflow auto) and so clips anything outside it. A border sits inside the box (React Native Web boxes are
// border-box), so a parent that clips at the box's edge can never cut it. Pure, no React Native import, so
// tests/edge.test.ts and the render check use the same reading of a box-shadow.

/** A 1px border in `color`; `shadows` are soft outer shadows only (lift, glow), never a ring. */
export function edge(color: string, shadows?: string): { borderWidth: 1; borderColor: string; boxShadow?: string } {
  return shadows ? { borderWidth: 1, borderColor: color, boxShadow: shadows } : { borderWidth: 1, borderColor: color };
}

/**
 * How far (px) a box-shadow's hard rings reach outside the box: shadows that aren't inset, with no offset and no
 * blur, and a positive spread. Reads both the authored order (`0px 0px 0px 1px red`) and the computed one
 * (`rgb(…) 0px 0px 0px 1px`).
 */
export function ringOutside(boxShadow: string | undefined | null): number {
  if (!boxShadow || boxShadow === "none") return 0;
  let reach = 0;
  for (const shadow of splitShadows(boxShadow)) {
    if (/\binset\b/.test(shadow)) continue;
    const lengths = (shadow.replace(/(rgba?|hsla?)\([^)]*\)/g, "").match(/-?\d*\.?\d+(px)?\b/g) ?? []).map(parseFloat);
    const [x = 0, y = 0, blur = 0, spread = 0] = lengths;
    if (x === 0 && y === 0 && blur === 0 && spread > 0) reach = Math.max(reach, spread);
  }
  return reach;
}

/** Splits a box-shadow list on the commas between shadows, not those inside rgba(…). */
function splitShadows(value: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "(") depth++;
    else if (value[i] === ")") depth--;
    else if (value[i] === "," && depth === 0) { out.push(value.slice(start, i)); start = i + 1; }
  }
  out.push(value.slice(start));
  return out.map((s) => s.trim()).filter(Boolean);
}
