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
  | "navRight";

export type KeyInput = {
  key: string;
  isComposing: boolean;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
};

export type EditorMode = "select" | "edit";

const NAV: Record<string, EditorCommand> = {
  ArrowUp: "navUp",
  ArrowDown: "navDown",
  ArrowLeft: "navLeft",
  ArrowRight: "navRight",
};

/**
 * Maps a key press to an editor command. While an IME is composing (Korean, Japanese…)
 * nothing is a command: the Enter that finishes a syllable must not also commit the text.
 * Edit mode only claims Enter (commit) and Escape (cancel); everything else, including
 * Shift+Enter (newline) and Ctrl+Z (the field's own undo), stays with the text field.
 */
export function resolveKey(e: KeyInput, mode: EditorMode): EditorCommand | null {
  if (e.isComposing) return null;
  const mod = e.ctrlKey || e.metaKey;

  if (mode === "edit") {
    if (mod) return null;
    if (e.key === "Enter" && !e.shiftKey) return "commitEdit";
    if (e.key === "Escape") return "cancelEdit";
    return null;
  }

  if (mod) {
    const k = e.key.toLowerCase();
    if (k === "z") return e.shiftKey ? "redo" : "undo";
    if (k === "y" && !e.shiftKey) return "redo";
    return null;
  }
  switch (e.key) {
    case "Tab":
      return e.shiftKey ? null : "addChild";
    case "Enter":
      return e.shiftKey ? null : "addSibling";
    case "Delete":
    case "Backspace":
      return "delete";
    case "F2":
    case " ":
      return "startEdit";
    default:
      return NAV[e.key] ?? null;
  }
}
