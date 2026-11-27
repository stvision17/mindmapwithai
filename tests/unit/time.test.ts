import { describe, it, expect } from "vitest";
import { toKstDay } from "@/server/time";

describe("toKstDay", () => {
  it("toKstDay converts UTC late night to next KST day", () => {
    expect(toKstDay(new Date("2026-11-26T23:30:00Z"))).toBe("2026-11-27");
    expect(toKstDay(new Date("2026-11-27T14:59:00Z"))).toBe("2026-11-27");
    expect(toKstDay(new Date("2026-11-27T15:00:00Z"))).toBe("2026-11-28");
  });
});
