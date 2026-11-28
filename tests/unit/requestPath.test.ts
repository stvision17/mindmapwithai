import { describe, expect, it } from "vitest";
import { pathOf } from "@/server/requestPath";
import { createKeyedQueue } from "@/server/mcp/handler";

describe("pathOf", () => {
  it("returns the path without query or hash", () => {
    expect(pathOf({ url: "/mcp" })).toBe("/mcp");
    expect(pathOf({ url: "/mcp?x=1#y" })).toBe("/mcp");
    expect(pathOf({ url: "/collab" })).toBe("/collab");
    expect(pathOf({})).toBe("/");
    expect(pathOf({ url: "/a/../mcp" })).toBe("/a/../mcp"); // raw, not normalised
    expect(pathOf({ url: "/_next/static/x.js?v=1" })).toBe("/_next/static/x.js");
  });

  it("never throws on malformed request targets", () => {
    for (const url of ["//", "/\\", "//x:99999/", "//x:99999/mcp", "http://[bad", "*", "", "\\\\", "%"]) {
      expect(() => pathOf({ url }), url).not.toThrow();
    }
    // malformed and protocol-relative targets are refused (never reinterpreted as host + path)
    for (const url of ["//", "/\\", "//x:99999/", "//x:99999/mcp", "//evil/mcp", "/\\evil/mcp"]) {
      expect(pathOf({ url }), url).toBeNull();
    }
  });

  it("reads absolute-form targets and refuses unparseable ones", () => {
    expect(pathOf({ url: "http://localhost:9094/mcp?a" })).toBe("/mcp");
    expect(pathOf({ url: "http://[bad" })).toBeNull();
    expect(pathOf({ url: "*" })).toBeNull();
  });
});

describe("createKeyedQueue", () => {
  it("runs jobs of one key one after another, other keys in parallel, and survives failures", async () => {
    const q = createKeyedQueue();
    const log: string[] = [];
    const job = (name: string, ms: number, fail = false) => async () => {
      log.push(`${name}:start`);
      await new Promise((r) => setTimeout(r, ms));
      log.push(`${name}:end`);
      if (fail) throw new Error("x");
      return name;
    };
    const a1 = q.run("a", job("a1", 30, true));
    const a2 = q.run("a", job("a2", 5));
    const b1 = q.run("b", job("b1", 5));
    await expect(a1).rejects.toThrow("x");
    await expect(a2).resolves.toBe("a2");
    await expect(b1).resolves.toBe("b1");
    expect(log.indexOf("a2:start")).toBeGreaterThan(log.indexOf("a1:end"));
    expect(log.indexOf("b1:start")).toBeLessThan(log.indexOf("a1:end"));
    expect(q.size()).toBe(0);
  });
});
