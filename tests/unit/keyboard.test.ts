import { describe, expect, it } from "vitest";
import { resolveKey, type KeyInput } from "@/lib/mindmap/keyboard";

const k = (key: string, o: Partial<KeyInput> = {}): KeyInput => ({
  key,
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
    expect(resolveKey(k("Escape", { isComposing: true }), "edit")).toBeNull();
  });

  it("Tab in select mode adds child", () => {
    expect(resolveKey(k("Tab"), "select")).toBe("addChild");
  });

  it("select mode: Enter sibling, Delete/Backspace delete, F2/Space edit, arrows navigate", () => {
    expect(resolveKey(k("Enter"), "select")).toBe("addSibling");
    expect(resolveKey(k("Delete"), "select")).toBe("delete");
    expect(resolveKey(k("Backspace"), "select")).toBe("delete");
    expect(resolveKey(k("F2"), "select")).toBe("startEdit");
    expect(resolveKey(k(" "), "select")).toBe("startEdit");
    expect(resolveKey(k("ArrowUp"), "select")).toBe("navUp");
    expect(resolveKey(k("ArrowDown"), "select")).toBe("navDown");
    expect(resolveKey(k("ArrowLeft"), "select")).toBe("navLeft");
    expect(resolveKey(k("ArrowRight"), "select")).toBe("navRight");
    expect(resolveKey(k("a"), "select")).toBeNull();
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
});
