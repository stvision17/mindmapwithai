import { describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import { shutdownOnStdinEnd } from "@/server/shutdown";

describe("shutdownOnStdinEnd", () => {
  it("does nothing unless SHUTDOWN_ON_STDIN_END=1", async () => {
    const stdin = new PassThrough();
    const shutdown = vi.fn();
    expect(shutdownOnStdinEnd({}, stdin, shutdown)).toBe(false);
    stdin.end();
    await new Promise((r) => setTimeout(r, 20));
    expect(shutdown).not.toHaveBeenCalled();
  });

  it("shuts down once when the launcher closes stdin, ignoring input before that", async () => {
    const stdin = new PassThrough();
    const shutdown = vi.fn();
    expect(shutdownOnStdinEnd({ SHUTDOWN_ON_STDIN_END: "1" }, stdin, shutdown)).toBe(true);
    stdin.write("hello\n");
    await new Promise((r) => setTimeout(r, 20));
    expect(shutdown).not.toHaveBeenCalled();
    stdin.end();
    await new Promise((r) => setTimeout(r, 20));
    expect(shutdown).toHaveBeenCalledWith("stdin closed");
  });
});
