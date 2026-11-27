import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

/** Task 9 extends this with the Hocuspocus handle. */
export interface CollabHandle {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
}

export interface Runtime {
  events: EventEmitter;
  collab: CollabHandle | null;
  /** Lazily created on first access (Task 2 adds createDb). */
  db?: unknown;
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
    globalThis.__mindmapRuntime = {
      events: new EventEmitter(),
      collab: null,
    };
  }
  return globalThis.__mindmapRuntime;
}
