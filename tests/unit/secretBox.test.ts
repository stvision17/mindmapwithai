import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { open, seal } from "@/server/crypto/secretBox";

const saved = process.env.STORAGE_SECRET;
beforeEach(() => {
  process.env.STORAGE_SECRET = "test-secret-one";
});
afterEach(() => {
  if (saved === undefined) delete process.env.STORAGE_SECRET;
  else process.env.STORAGE_SECRET = saved;
});

describe("secret box", () => {
  it("seals and opens; the sealed text never shows the secret", () => {
    const s = seal("1//refresh-token-한글");
    expect(s.startsWith("v1.")).toBe(true);
    expect(s).not.toContain("refresh");
    expect(open(s)).toBe("1//refresh-token-한글");
    expect(seal("same")).not.toBe(seal("same"));
  });

  it("refuses a tampered value or another key", () => {
    const s = seal("token");
    const parts = s.split(".");
    const flipped = parts[3][0] === "A" ? "B" : "A";
    expect(() => open([...parts.slice(0, 3), flipped + parts[3].slice(1)].join("."))).toThrow();
    process.env.STORAGE_SECRET = "another-secret";
    expect(() => open(s)).toThrow();
  });

  it("refuses to work without STORAGE_SECRET", () => {
    delete process.env.STORAGE_SECRET;
    expect(() => seal("x")).toThrow();
  });
});
