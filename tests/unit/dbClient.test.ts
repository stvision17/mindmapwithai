import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createDb, createPool } from "@/server/db/client";

/** pg-pool emits 'error' when an idle client dies (DB restart, network blip). Unhandled, it kills the process. */
describe("db pool", () => {
  it("survives an idle-client error emitted by the pool", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = createDb("postgres://u:p@127.0.0.1:1/none");
    const pool = (db as unknown as { $client: import("pg").Pool }).$client;
    expect(() => pool.emit("error", new Error("terminating connection due to administrator command"))).not.toThrow();
    expect(spy).toHaveBeenCalledWith("[db] idle client error:", "terminating connection due to administrator command");
    await pool.end();
    spy.mockRestore();
  });

  it("createPool (scripts) also has an error listener", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const pool = createPool("postgres://u:p@127.0.0.1:1/none");
    expect(() => pool.emit("error", new Error("x"))).not.toThrow();
    await pool.end();
    spy.mockRestore();
  });

  it("attaches an error handler to every connected client (checked-out clients, e.g. transactions)", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const pool = createPool("postgres://u:p@127.0.0.1:1/none");
    const client = new EventEmitter();
    pool.emit("connect", client as never);
    expect(client.listenerCount("error")).toBe(1);
    expect(() => client.emit("error", new Error("Connection terminated unexpectedly"))).not.toThrow();
    expect(spy).toHaveBeenCalledWith("[db] client error", "Connection terminated unexpectedly");
    await pool.end();
    spy.mockRestore();
  });
});
