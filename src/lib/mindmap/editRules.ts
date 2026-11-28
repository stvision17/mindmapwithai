/** What ending an inline edit (Enter or blur/click-away) does to the node. */
export type EndEdit =
  /** A brand-new node left empty: take it back, leaving no undo step (like Esc). */
  | { kind: "removeFresh" }
  /** An existing childless node emptied: delete it (one undo step). */
  | { kind: "delete" }
  /** Nothing to write: unchanged text, or an emptied node that must stay (root / has children). */
  | { kind: "keep" }
  | { kind: "write"; text: string };

/**
 * Decision 1 (2026-11-28): an empty node is a deleted node. Whitespace-only counts as empty;
 * trailing whitespace is never stored. The root and nodes with children keep their old text.
 */
export function endEditAction(o: {
  text: string;
  previous: string;
  fresh: boolean;
  isRoot: boolean;
  hasChildren: boolean;
}): EndEdit {
  const value = o.text.replace(/\s+$/, "");
  if (value.trim() === "") {
    if (o.fresh && !o.isRoot && !o.hasChildren) return { kind: "removeFresh" };
    if (o.isRoot || o.hasChildren) return { kind: "keep" };
    return { kind: "delete" };
  }
  return value === o.previous ? { kind: "keep" } : { kind: "write", text: value };
}
