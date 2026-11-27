import { describe, it, expect, vi } from "vitest";

describe("getRuntime", () => {
  it("getRuntime returns same object across module re-imports", async () => {
    const first = (await import("@/server/runtime")).getRuntime();
    vi.resetModules();
    const second = (await import("@/server/runtime")).getRuntime();
    expect(second).toBe(first);
    expect(first.events).toBeDefined();
    expect(first.collab).toBeNull();
  });
});
