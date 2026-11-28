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

/** Characters above which a node's text counts as long (spec 2.6). */
export const LONG_TEXT_CHARS = 80;

/**
 * Long text (spec 2.6): over 80 characters (code points) or any line break. AI 정리하기 on a
 * long node splits its text into sub-branches instead of tidying its children. The server
 * decides from the stored text; the editor mirrors it for its gates and wording.
 */
export function isLongText(text: string): boolean {
  return /[\r\n]/.test(text) || [...text].length > LONG_TEXT_CHARS;
}
