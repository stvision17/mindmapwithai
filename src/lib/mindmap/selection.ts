/** Editor selection: one primary node plus any others picked with Ctrl+click, a box or 선택 모드. */

/** `primary` is the last clicked node (keyboard, AI, toolbar); `ids` always holds it when set. */
export type Selection = { primary: string | null; ids: ReadonlySet<string> };
export const NO_SELECTION: Selection = { primary: null, ids: new Set() };
const single = (id: string | null): Selection => (id ? { primary: id, ids: new Set([id]) } : NO_SELECTION);

export type SelectionAction =
  | string
  | null
  /** Updater on the primary: returning it unchanged keeps a multi-selection as it is. */
  | ((primary: string | null) => string | null)
  /** Ctrl+click / 선택 모드 tap: add or remove one node (the primary follows the last added). */
  | { toggle: string }
  /** Selection box: these nodes (`add` keeps the current ones too). */
  | { many: string[]; add: boolean }
  /** Drops ids that are no longer on the canvas; the primary falls back to the last remaining one. */
  | { keep: Readonly<Record<string, unknown>> };

export function selectionReducer(prev: Selection, a: SelectionAction): Selection {
  if (typeof a === "function") {
    const next = a(prev.primary);
    return next === prev.primary ? prev : single(next);
  }
  if (a === null || typeof a === "string") return prev.primary === a && prev.ids.size === (a ? 1 : 0) ? prev : single(a);
  if ("keep" in a) {
    const has = (id: string) => Object.prototype.hasOwnProperty.call(a.keep, id);
    if ([...prev.ids].every(has)) return prev;
    const ids = new Set([...prev.ids].filter(has));
    const primary = prev.primary && ids.has(prev.primary) ? prev.primary : ([...ids].pop() ?? null);
    return primary ? { primary, ids } : NO_SELECTION;
  }
  if ("toggle" in a) {
    const ids = new Set(prev.ids);
    if (ids.has(a.toggle)) {
      ids.delete(a.toggle);
      const primary = prev.primary === a.toggle ? ([...ids].pop() ?? null) : prev.primary;
      return primary ? { primary, ids } : NO_SELECTION;
    }
    ids.add(a.toggle);
    return { primary: a.toggle, ids };
  }
  const ids = new Set(a.add ? prev.ids : []);
  for (const id of a.many) ids.add(id);
  if (!ids.size) return NO_SELECTION;
  const primary = prev.primary && ids.has(prev.primary) ? prev.primary : (a.many[a.many.length - 1] ?? [...ids].pop()!);
  return { primary, ids };
}
