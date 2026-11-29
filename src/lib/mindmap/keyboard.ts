export type EditorCommand =
  | "addChild"
  | "addSibling"
  | "delete"
  | "startEdit"
  | "commitEdit"
  | "cancelEdit"
  | "undo"
  | "redo"
  | "navUp"
  | "navDown"
  | "navLeft"
  | "navRight"
  | "aiExpand"
  | "aiOrganize"
  | "aiReduce"
  | "comment"
  | "moveUp"
  | "moveDown"
  | "outdent"
  | "toggleCollapse"
  | "help"
  | "clearSelection";

export type KeyInput = {
  key: string;
  /** Physical key (`KeyQ`, `Slash`…): the only thing a Korean IME leaves alone. */
  code?: string;
  isComposing: boolean;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey?: boolean;
  repeat?: boolean;
};

export type EditorMode = "select" | "edit";

const NAV: Record<string, EditorCommand> = {
  ArrowUp: "navUp",
  ArrowDown: "navDown",
  ArrowLeft: "navLeft",
  ArrowRight: "navRight",
};
const REPEATABLE = new Set<EditorCommand>(["navUp", "navDown", "navLeft", "navRight", "undo", "redo"]);

/** Letter shortcuts by physical key; the Latin `key` is only a fallback for events without `code`. */
const LETTERS: [code: string, latin: string, cmd: EditorCommand][] = [
  ["KeyQ", "q", "aiExpand"],
  ["KeyW", "w", "aiOrganize"],
  ["KeyE", "e", "aiReduce"],
  ["KeyC", "c", "comment"],
];

function isKey(e: KeyInput, code: string, latin: string): boolean {
  if (e.code) return e.code === code;
  return e.key.toLowerCase() === latin;
}

/**
 * Maps a key press to an editor command. Select mode: Space = new child, Tab = new sibling
 * (both open the new node for typing), Shift+Tab = outdent, Enter/F2 = edit, Delete/Backspace
 * = delete, Ctrl/⌘+Z undo, Ctrl/⌘+Shift+Z or Ctrl+Y redo, arrows move the selection,
 * Alt+↑/↓ reorder among siblings, Q/W/E (also Ctrl+Q / Ctrl+E) = AI 가지 늘리기/정리하기/줄이기,
 * C = 댓글, `/` = collapse/expand, `?` = help, Esc = clear selection.
 *
 * Letters and punctuation match on `code`, so they work with the Korean IME on (its `key`
 * may be "Process" or a jamo). While an IME is composing nothing is a command: the Enter that
 * finishes a syllable must not also commit the text. A held key (`repeat`) only repeats arrow
 * navigation and undo/redo; one-shot commands (AI, delete, add…) never fire twice from one press.
 * Ctrl+W/T/N belong to the browser and are never bound; neither are Ctrl+C/V/X/A/F.
 *
 * Edit mode only claims Enter (commit) and Escape (cancel); everything else, including
 * Shift+Enter (newline) and Ctrl+Z (the field's own undo), stays with the text field.
 */
export function resolveKey(e: KeyInput, mode: EditorMode): EditorCommand | null {
  if (e.isComposing) return null;
  const mod = e.ctrlKey || e.metaKey;

  if (mode === "edit") {
    if (mod || e.altKey) return null;
    if (e.key === "Enter" && !e.shiftKey) return "commitEdit";
    if (e.key === "Escape") return "cancelEdit";
    return null;
  }

  const cmd = resolveSelect(e, mod);
  if (cmd && e.repeat && !REPEATABLE.has(cmd)) return null;
  return cmd;
}

function resolveSelect(e: KeyInput, mod: boolean): EditorCommand | null {
  if (e.altKey) {
    if (mod || e.shiftKey) return null;
    if (e.key === "ArrowUp") return "moveUp";
    if (e.key === "ArrowDown") return "moveDown";
    return null;
  }

  if (mod) {
    if (isKey(e, "KeyZ", "z")) return e.shiftKey ? "redo" : "undo";
    if (isKey(e, "KeyY", "y")) return e.shiftKey ? null : "redo";
    if (e.shiftKey) return null;
    if (isKey(e, "KeyQ", "q")) return "aiExpand";
    if (isKey(e, "KeyE", "e")) return "aiReduce";
    return null; // Ctrl+W/T/N/C/V/X/A/F… stay with the browser
  }

  for (const [code, latin, cmd] of LETTERS) {
    if (isKey(e, code, latin)) return e.shiftKey ? null : cmd;
  }
  if (e.key === "?" || (e.code === "Slash" && e.shiftKey)) return "help";
  if (e.code === "Slash" || e.code === "NumpadDivide" || e.key === "/") return e.shiftKey ? null : "toggleCollapse";

  switch (e.key) {
    case " ":
      return e.shiftKey ? null : "addChild"; // the editor opens the new child for typing
    case "Tab":
      return e.shiftKey ? "outdent" : "addSibling"; // addSibling on the root adds a child
    case "Enter":
    case "F2":
      return e.shiftKey ? null : "startEdit";
    case "Delete":
    case "Backspace":
      return "delete";
    case "Escape":
      return "clearSelection";
    default:
      return NAV[e.key] ?? null;
  }
}
