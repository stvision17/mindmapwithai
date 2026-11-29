import { describe, expect, it } from "vitest";
import { AUTOSTART_KEY, AUTOSTART_MAX_AGE_MS, consumeAutostart, markAutostart } from "@/lib/meetings/autostart";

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
    markAutostart("m1", s, 1_000);
    expect(JSON.parse(s.getItem(AUTOSTART_KEY)!)).toEqual({ id: "m1", at: 1_000 });
    expect(consumeAutostart("m1", s, 3_000)).toBe(true);
    expect(consumeAutostart("m1", s, 3_000)).toBe(false); // consumed: a reload does not start again
  });

  it("a marker older than 30 s, from the future, or in the old plain-id form never starts recording", () => {
    const s = memStorage();
    markAutostart("m1", s, 1_000);
    expect(consumeAutostart("m1", s, 1_000 + AUTOSTART_MAX_AGE_MS + 1)).toBe(false);
    expect(s.getItem(AUTOSTART_KEY)).toBeNull();
    markAutostart("m1", s, 1_000);
    expect(consumeAutostart("m1", s, 1_000 + AUTOSTART_MAX_AGE_MS)).toBe(true);
    markAutostart("m1", s, 10_000);
    expect(consumeAutostart("m1", s, 5_000)).toBe(false); // clock went back far: ignored
    s.setItem(AUTOSTART_KEY, "m1");
    expect(consumeAutostart("m1", s, 5_000)).toBe(false);
    s.setItem(AUTOSTART_KEY, '{"id":"m1","at":"x"}');
    expect(consumeAutostart("m1", s, 5_000)).toBe(false);
    expect(s.getItem(AUTOSTART_KEY)).toBeNull();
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
