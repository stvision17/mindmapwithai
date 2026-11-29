import { describe, expect, it } from "vitest";
import { AUTOSTART_KEY, consumeAutostart, markAutostart } from "@/lib/meetings/autostart";

function memStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, String(v)),
  };
}

describe("one-shot recording autostart marker", () => {
  it("starts only once, for the meeting the new-meeting page just created", () => {
    const s = memStorage();
    markAutostart("m1", s);
    expect(s.getItem(AUTOSTART_KEY)).toBe("m1");
    expect(consumeAutostart("m1", s)).toBe(true);
    expect(consumeAutostart("m1", s)).toBe(false); // consumed: a reload does not start again
  });

  it("a URL alone (no marker) or another meeting's marker never starts recording; the marker is used up either way", () => {
    const s = memStorage();
    expect(consumeAutostart("m1", s)).toBe(false);
    markAutostart("m2", s);
    expect(consumeAutostart("m1", s)).toBe(false);
    expect(s.getItem(AUTOSTART_KEY)).toBeNull();
  });

  it("storage that throws (blocked, private mode) means no autostart and no error", () => {
    const broken = {
      getItem() {
        throw new Error("blocked");
      },
      setItem() {
        throw new Error("blocked");
      },
      removeItem() {
        throw new Error("blocked");
      },
    } as unknown as Storage;
    expect(() => markAutostart("m1", broken)).not.toThrow();
    expect(consumeAutostart("m1", broken)).toBe(false);
    expect(consumeAutostart("m1", undefined)).toBe(false);
  });
});
