// New workspace has no slot above the message box: a plugin item sits among the setup fields (project, host,
// directory, what to launch), in one row on wide layouts and stacked on phones. The live bar gets a line of its own,
// last, right above the box, the same place as in a chat: the row wraps and the item takes a whole line; stacked,
// it only moves last. It never sits beside or over a setup field. Works on element-shaped objects so it's testable
// without a DOM (tests/setup-line.test.ts); client/web.ts hands it the real elements.

export interface LineElement {
  parentElement: LineElement | null;
  childElementCount: number;
  style: Record<string, string | undefined>;
}
export type Computed = (node: LineElement) => { display: string; flexDirection: string };

/** Moves `root` (the item's own outer element) onto a line of its own, last. Returns the undo. */
export function ownLine(root: LineElement, computed: Computed): () => void {
  // Climb past wrappers that hold only this item, to the container of the setup fields.
  let item = root;
  let fields = root.parentElement;
  while (fields && !(computed(fields).display === "flex" && fields.childElementCount > 1)) {
    item = fields;
    fields = fields.parentElement;
  }
  if (!fields) return () => undefined;
  const row = computed(fields).flexDirection.startsWith("row");
  const undo: Array<() => void> = [];
  const set = (node: LineElement, key: string, value: string) => {
    const before = node.style[key];
    node.style[key] = value;
    undo.push(() => { node.style[key] = before ?? ""; });
  };
  if (row) {
    set(fields, "flexWrap", "wrap");
    set(item, "flexBasis", "100%");
    set(item, "maxWidth", "100%");
  }
  set(item, "order", "999");
  return () => { for (const step of undo.reverse()) step(); };
}
