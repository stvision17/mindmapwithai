import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { DB } from "@/server/db/client";
import { createAuth } from "@/server/auth/auth";
import { signCollabToken } from "@/server/collab/auth";
import { createMap } from "@/server/services/maps";
import { createGracefulShutdown } from "@/server/shutdown";
import { addChild } from "@/lib/mindmap/doc";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser } from "../helpers/fixtures";
import { TEST_SECRET, docTexts, rootOf, startCollab, storedTexts, waitFor, type CollabTestEnv } from "../helpers/collab";

let db: DB;
let env: CollabTestEnv;
let httpServer: Server;
let userId: string;
let mapId: string;

beforeEach(async () => {
  db = await createTestDb();
  const auth = createAuth(db, { secret: TEST_SECRET, baseURL: "http://localhost:9194" });
  userId = (await createUser(db, { username: `owner_${Math.random().toString(36).slice(2, 7)}` })).id;
  const p = await createProjectFor(db, userId, "P");
  mapId = (await createMap(db, userId, { projectId: p.id, title: "M", templateKey: "blank" })).id;
  // A store debounce far longer than the test: only the shutdown flush can persist the edit.
  env = await startCollab({ db, auth, debounceMs: 60_000 });
  httpServer = createServer((_req, res) => res.end("ok"));
  await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
});

afterEach(async () => {
  await env.close().catch(() => {});
  if (httpServer.listening) await new Promise<void>((r) => httpServer.close(() => r()));
});

describe("graceful shutdown", () => {
  it("stores an edit still inside the debounce window, closes the server and the DB, then exits 0", async () => {
    const c = env.connect(signCollabToken(TEST_SECRET, userId), mapId);
    await waitFor(() => c.provider.isSynced, 8000, "synced");
    addChild(c.doc, rootOf(c.doc), "unsaved-edit");
    await waitFor(() => {
      const live = env.handle.getLiveState(mapId);
      return !!live && docTexts(live).includes("unsaved-edit");
    }, 8000, "edit reached the server");
    expect(await storedTexts(db, mapId)).not.toContain("unsaved-edit");

    const order: string[] = [];
    const exit = vi.fn((code: number) => void order.push(`exit:${code}`));
    const shutdown = createGracefulShutdown({
      server: httpServer,
      getCollab: () => env.handle,
      closeDb: async () => void order.push("db"),
      exit,
      log: () => {},
    });
    const first = shutdown("SIGTERM");
    const second = shutdown("SIGINT"); // Ctrl+C can arrive twice; must not cut the flush short
    await Promise.all([first, second]);

    expect(await storedTexts(db, mapId)).toContain("unsaved-edit");
    expect(httpServer.listening).toBe(false);
    expect(order).toEqual(["db", "exit:0"]);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("does not wait for upgraded sockets the realtime server does not own", async () => {
    const held: import("node:stream").Duplex[] = [];
    httpServer.on("upgrade", (_req, socket) => {
      held.push(socket);
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    });
    const { connect } = await import("node:net");
    const port = (httpServer.address() as import("node:net").AddressInfo).port;
    const client = connect(port, "127.0.0.1");
    client.on("error", () => {});
    client.write(`GET /_next/webpack-hmr HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
    await waitFor(() => held.length > 0, 4000, "upgrade held");

    const exit = vi.fn();
    const shutdown = createGracefulShutdown({
      server: httpServer,
      getCollab: () => null,
      closeDb: async () => {},
      exit,
      timeoutMs: 5000,
      log: () => {},
    });
    const t0 = Date.now();
    await shutdown("SIGINT");
    expect(exit).toHaveBeenCalledWith(0);
    expect(Date.now() - t0).toBeLessThan(3000);
    client.destroy();
  });

  it("stops the meeting queue before closing the DB", async () => {
    const order: string[] = [];
    const exit = vi.fn();
    const shutdown = createGracefulShutdown({
      server: httpServer,
      getCollab: () => null,
      getMeetingQueue: () => ({ stop: async () => void order.push("queue") }),
      closeDb: async () => void order.push("db"),
      exit,
      log: () => {},
    });
    await shutdown("SIGTERM");
    expect(order).toEqual(["queue", "db"]);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("waits for the mail worker to stop before closing the DB", async () => {
    const order: string[] = [];
    const exit = vi.fn();
    const shutdown = createGracefulShutdown({
      server: httpServer,
      getCollab: () => null,
      getMailWorker: () => ({ stop: () => new Promise<void>((r) => setTimeout(() => (order.push("mail"), r()), 50)) }),
      closeDb: async () => void order.push("db"),
      exit,
      log: () => {},
    });
    await shutdown("SIGTERM");
    expect(order).toEqual(["mail", "db"]);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("exits 1 after the hard timeout when flushing hangs", async () => {
    const exit = vi.fn();
    const shutdown = createGracefulShutdown({
      server: httpServer,
      getCollab: () => ({ destroy: () => new Promise<void>(() => {}) }),
      closeDb: async () => {},
      exit,
      timeoutMs: 100,
      log: () => {},
    });
    void shutdown("SIGTERM");
    await waitFor(() => exit.mock.calls.length > 0, 2000, "forced exit");
    expect(exit).toHaveBeenCalledWith(1);
  });
});
