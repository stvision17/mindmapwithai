import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { createDb, type DB } from "@/server/db/client";

/** Task 9 extends this with the Hocuspocus handle. */
export interface CollabHandle {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
}

export interface Runtime {
  events: EventEmitter;
  collab: CollabHandle | null;
  /** Lazily created from DATABASE_URL on first access, then cached. */
  readonly db: DB;
}

declare global {
  var __mindmapRuntime: Runtime | undefined;
}

/**
 * Single per-process runtime. Stored on globalThis so the custom server (tsx)
 * and Next's bundled route handlers share one instance.
 */
export function getRuntime(): Runtime {
  if (!globalThis.__mindmapRuntime) {
    let db: DB | undefined;
    globalThis.__mindmapRuntime = {
      events: new EventEmitter(),
      collab: null,
      get db() {
        return (db ??= createDb(process.env.DATABASE_URL));
      },
    };
  }
  return globalThis.__mindmapRuntime;
}
