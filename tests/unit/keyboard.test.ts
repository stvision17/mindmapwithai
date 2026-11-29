import { describe, expect, it } from "vitest";
import { resolveKey, type KeyInput } from "@/lib/mindmap/keyboard";

const k = (key: string, o: Partial<KeyInput> = {}): KeyInput => ({
  key,
  code: "",
  isComposing: false,
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  ...o,
});

describe("resolveKey", () => {
  it("Enter while composing Korean returns null", () => {
    expect(resolveKey(k("Enter", { isComposing: true }), "edit")).toBeNull();
    expect(resolveKey(k("Enter", { isComposing: true }), "select")).toBeNull();
    // any key during composition, in both modes
    expect(resolveKey(k("Tab", { isComposing: true }), "select")).toBeNull();
    expect(resolveKey(k(" ", { isComposing: true }), "select")).toBeNull();
    expect(resolveKey(k("Escape", { isComposing: true }), "edit")).toBeNull();
  });

  it("Space in select mode adds child (the editor opens it for typing)", () => {
    expect(resolveKey(k(" "), "select")).toBe("addChild");
  });

  it("Tab in select mode adds sibling", () => {
    expect(resolveKey(k("Tab"), "select")).toBe("addSibling");
    expect(resolveKey(k("Tab", { shiftKey: true }), "select")).toBe("outdent");
  });

  it("Enter in select mode edits the selected node; F2 too", () => {
    expect(resolveKey(k("Enter"), "select")).toBe("startEdit");
    expect(resolveKey(k("F2"), "select")).toBe("startEdit");
    expect(resolveKey(k("Enter", { shiftKey: true }), "select")).toBeNull();
  });

  it("select mode: Delete/Backspace delete, arrows navigate, letters do nothing", () => {
    expect(resolveKey(k("Delete"), "select")).toBe("delete");
    expect(resolveKey(k("Backspace"), "select")).toBe("delete");
    expect(resolveKey(k("ArrowUp"), "select")).toBe("navUp");
    expect(resolveKey(k("ArrowDown"), "select")).toBe("navDown");
    expect(resolveKey(k("ArrowLeft"), "select")).toBe("navLeft");
    expect(resolveKey(k("ArrowRight"), "select")).toBe("navRight");
    expect(resolveKey(k("a"), "select")).toBeNull();
    expect(resolveKey(k("Escape"), "select")).toBe("clearSelection");
  });

  it("Enter in edit mode commits", () => {
    expect(resolveKey(k("Enter"), "edit")).toBe("commitEdit");
    expect(resolveKey(k("Escape"), "edit")).toBe("cancelEdit");
  });

  it("Shift+Enter in edit mode returns null", () => {
    expect(resolveKey(k("Enter", { shiftKey: true }), "edit")).toBeNull();
  });

  it("edit mode leaves editing keys to the text field", () => {
    for (const key of ["Tab", "Delete", "Backspace", " ", "ArrowLeft", "a", "F2"]) {
      expect(resolveKey(k(key), "edit")).toBeNull();
    }
    expect(resolveKey(k("z", { ctrlKey: true }), "edit")).toBeNull(); // the textarea's own undo
  });

  it("Ctrl+Z undo, Ctrl+Shift+Z redo, Meta+Z undo", () => {
    expect(resolveKey(k("z", { ctrlKey: true }), "select")).toBe("undo");
    expect(resolveKey(k("Z", { ctrlKey: true, shiftKey: true }), "select")).toBe("redo");
    expect(resolveKey(k("z", { ctrlKey: true, shiftKey: true }), "select")).toBe("redo");
    expect(resolveKey(k("z", { metaKey: true }), "select")).toBe("undo");
    expect(resolveKey(k("z", { metaKey: true, shiftKey: true }), "select")).toBe("redo");
    expect(resolveKey(k("y", { ctrlKey: true }), "select")).toBe("redo");
  });

  it("modified keys other than undo/redo are not editor commands", () => {
    expect(resolveKey(k("Tab", { ctrlKey: true }), "select")).toBeNull();
    expect(resolveKey(k("Enter", { metaKey: true }), "select")).toBeNull();
    expect(resolveKey(k("Backspace", { ctrlKey: true }), "select")).toBeNull();
  });

  // ---- feedback round 1 shortcuts

  const c = (code: string, key: string, o: Partial<KeyInput> = {}) => k(key, { code, ...o });

  it("Q/W/E/C match the physical key, with Korean IME (Process or jamo) and without", () => {
    const cases: [string, string, string, string][] = [
      ["KeyQ", "q", "ㅂ", "aiExpand"],
      ["KeyW", "w", "ㅈ", "aiOrganize"],
      ["KeyE", "e", "ㄷ", "aiReduce"],
      ["KeyC", "c", "ㅊ", "comment"],
    ];
    for (const [code, latin, jamo, cmd] of cases) {
      expect(resolveKey(c(code, latin), "select")).toBe(cmd);
      expect(resolveKey(c(code, "Process"), "select")).toBe(cmd);
      expect(resolveKey(c(code, jamo), "select")).toBe(cmd);
      expect(resolveKey(c(code, latin.toUpperCase(), { shiftKey: true }), "select")).toBeNull();
      expect(resolveKey(c(code, latin, { altKey: true }), "select")).toBeNull();
      // no code reported (synthetic events): fall back to the Latin key
      expect(resolveKey(k(latin), "select")).toBe(cmd);
    }
    // a jamo alone without a code is not guessed
    expect(resolveKey(k("ㅂ"), "select")).toBeNull();
    // the physical key wins over a remapped key
    expect(resolveKey(c("KeyA", "q"), "select")).toBeNull();
  });

  it("/ toggles collapse and ? opens help, by code too", () => {
    expect(resolveKey(c("Slash", "/"), "select")).toBe("toggleCollapse");
    expect(resolveKey(c("Slash", "Process"), "select")).toBe("toggleCollapse");
    expect(resolveKey(c("NumpadDivide", "/"), "select")).toBe("toggleCollapse");
    expect(resolveKey(c("Slash", "?", { shiftKey: true }), "select")).toBe("help");
    expect(resolveKey(c("Slash", "Process", { shiftKey: true }), "select")).toBe("help");
    expect(resolveKey(k("?", { shiftKey: true }), "select")).toBe("help");
    expect(resolveKey(k("/"), "select")).toBe("toggleCollapse");
  });

  it("Ctrl+Q and Ctrl+E map to AI; Ctrl+W/T/N are never bound", () => {
    expect(resolveKey(c("KeyQ", "q", { ctrlKey: true }), "select")).toBe("aiExpand");
    expect(resolveKey(c("KeyQ", "Process", { ctrlKey: true }), "select")).toBe("aiExpand");
    expect(resolveKey(c("KeyE", "e", { ctrlKey: true }), "select")).toBe("aiReduce");
    expect(resolveKey(c("KeyE", "e", { metaKey: true }), "select")).toBe("aiReduce");
    expect(resolveKey(c("KeyW", "w", { ctrlKey: true }), "select")).toBeNull();
    expect(resolveKey(c("KeyT", "t", { ctrlKey: true }), "select")).toBeNull();
    expect(resolveKey(c("KeyN", "n", { ctrlKey: true }), "select")).toBeNull();
    expect(resolveKey(c("KeyQ", "Q", { ctrlKey: true, shiftKey: true }), "select")).toBeNull();
  });

  it("Ctrl+C/V/X/A/F stay with the browser", () => {
    for (const [code, key] of [["KeyC", "c"], ["KeyV", "v"], ["KeyX", "x"], ["KeyA", "a"], ["KeyF", "f"]]) {
      expect(resolveKey(c(code, key, { ctrlKey: true }), "select")).toBeNull();
      expect(resolveKey(c(code, key, { metaKey: true }), "select")).toBeNull();
      expect(resolveKey(c(code, key, { ctrlKey: true }), "edit")).toBeNull();
    }
  });

  it("undo/redo match the physical key with the IME on", () => {
    expect(resolveKey(c("KeyZ", "Process", { ctrlKey: true }), "select")).toBe("undo");
    expect(resolveKey(c("KeyZ", "ㅋ", { ctrlKey: true, shiftKey: true }), "select")).toBe("redo");
    expect(resolveKey(c("KeyY", "ㅛ", { ctrlKey: true }), "select")).toBe("redo");
  });

  it("Alt+ArrowUp/Down reorder; other Alt combinations do nothing", () => {
    expect(resolveKey(c("ArrowUp", "ArrowUp", { altKey: true }), "select")).toBe("moveUp");
    expect(resolveKey(c("ArrowDown", "ArrowDown", { altKey: true }), "select")).toBe("moveDown");
    expect(resolveKey(c("ArrowLeft", "ArrowLeft", { altKey: true }), "select")).toBeNull();
    expect(resolveKey(c("ArrowUp", "ArrowUp", { altKey: true, ctrlKey: true }), "select")).toBeNull();
    expect(resolveKey(c("Space", " ", { altKey: true }), "select")).toBeNull();
    expect(resolveKey(c("Enter", "Enter", { altKey: true }), "edit")).toBeNull();
  });

  it("a held key (repeat) never repeats one-shot commands; arrows still repeat", () => {
    const oneShot = [
      ["KeyQ", "q"], ["KeyW", "w"], ["KeyE", "e"], ["KeyC", "c"], ["Slash", "/"],
      ["Space", " "], ["Tab", "Tab"], ["Delete", "Delete"], ["Enter", "Enter"],
    ];
    for (const [code, key] of oneShot) expect(resolveKey(c(code, key, { repeat: true }), "select")).toBeNull();
    expect(resolveKey(c("KeyQ", "q", { repeat: true, ctrlKey: true }), "select")).toBeNull();
    expect(resolveKey(c("ArrowUp", "ArrowUp", { repeat: true, altKey: true }), "select")).toBeNull();
    expect(resolveKey(c("ArrowDown", "ArrowDown", { repeat: true }), "select")).toBe("navDown");
    expect(resolveKey(c("KeyZ", "z", { repeat: true, ctrlKey: true }), "select")).toBe("undo");
    expect(resolveKey(c("KeyY", "y", { repeat: true, ctrlKey: true }), "select")).toBe("redo");
  });

  it("new shortcuts are all null while composing and in edit mode", () => {
    const presses = [
      c("KeyQ", "q"), c("KeyW", "w"), c("KeyE", "e"), c("KeyC", "c"), c("Slash", "/"),
      c("Slash", "?", { shiftKey: true }), c("KeyQ", "q", { ctrlKey: true }), c("KeyE", "e", { ctrlKey: true }),
      c("ArrowUp", "ArrowUp", { altKey: true }), c("Tab", "Tab", { shiftKey: true }),
    ];
    for (const p of presses) {
      expect(resolveKey({ ...p, isComposing: true }, "select")).toBeNull();
      expect(resolveKey(p, "edit")).toBeNull();
    }
  });
});
