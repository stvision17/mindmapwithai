import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Hocuspocus } from "@hocuspocus/server";
import type * as Y from "yjs";
import { createDb, type DB } from "@/server/db/client";
import type { AiRuntime } from "@/server/ai/runtime";
// type-only: the socket server and STT client (which use `ws`) are created by server.ts, never by routes
import type { MeetingAudioHandle } from "@/server/meetings/audio-socket";
import type { SttClient } from "@/server/meetings/stt-client";
import type { KeyedQueue } from "@/server/mcp/tools";
import { meetingEvents, type MeetingEvents } from "@/server/meetings/events";
import type { TermChange } from "@/server/meetings/types";

/** The running realtime server (src/server/collab/server.ts), set by server.ts. */
export interface CollabHandle {
  hocuspocus: Hocuspocus;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** Cuts the user's live connections (all, or only those to a map / any map of a project). */
  disconnectUser(userId: string, scope?: { mapId?: string; projectId?: string }): void;
  /** Replaces the map's content for every connected client and persists it. */
  replaceDocument(mapId: string, snapshot: Uint8Array): Promise<void>;
  /**
   * Edits the map as a server-side actor (e.g. the Claude bot over MCP): runs `fn` in one
   * transaction on a direct connection, so every node it writes is stamped with the actor
   * (kind "ai"), persists, and works when nobody has the map open. Not atomic: writes made
   * before `fn` throws persist, so validate inside `fn`, against the doc it gets, before writing.
   */
  editMap(mapId: string, actor: { userId: string; kind: "ai" }, fn: (doc: Y.Doc) => void): Promise<void>;
  /** Current in-memory state of a loaded map document, or null when nobody has it open. */
  getLiveState(mapId: string): Uint8Array | null;
  /** Unsubscribes from runtime events, closes sockets and flushes pending stores. */
  destroy(): Promise<void>;
}

export interface Runtime {
  events: EventEmitter;
  collab: CollabHandle | null;
  /** Lazily created from DATABASE_URL on first access, then cached. */
  readonly db: DB;
  /** Live meeting audio socket (src/server/meetings/audio-socket.ts), set by server.ts. */
  meetingAudio?: MeetingAudioHandle | null;
  /** Local STT service client (fake with STT_FAKE=1), set by server.ts. */
  stt?: SttClient | null;
  /** Per-meeting SSE event bus. */
  meetingEvents?: MeetingEvents;
  /**
   * Called when a recording is ready for the final pass, and by 「받아쓰기 요청」. server.ts sets it to the job
   * queue's `kick` (src/server/meetings/queue.ts, server.ts graph only); a no-op while meetings are off.
   */
  onRecordingFinished?: (meetingId: string) => void;
  /**
   * Called by the speakers route after names are saved. server.ts sets it (meetings on only) to a closure calling
   * `renameSpeakersInMap` (map-writer.ts, server.ts graph only: carry-in d); unset = no map rename.
   */
  onSpeakersNamed?: (meetingId: string) => void;
  /**
   * Called by the material routes after a material was added or removed. server.ts sets it (meetings on only) to
   * `meetingAudio.refreshHotwords`: a recording's live STT session is swapped for the new hotwords.
   */
  onMaterialsChanged?: (meetingId: string) => void;
  /**
   * 🟣 term review in the meeting map (node text and note), called by applyTerm after its transaction. server.ts sets
   * it (meetings on only) to applyTermInMap / revertTermInMap (map-writer.ts, server.ts graph only: carry-in d); unset =
   * the map is left as it is. `apply` answers the exact changes it made, `revert` undoes those still as written.
   */
  meetingMapTerms?: {
    apply(meetingId: string, userId: string, from: string, to: string): Promise<TermChange[]>;
    revert(meetingId: string, userId: string, changes: TermChange[]): Promise<void>;
  };
  /**
   * 「자료로 다시 정리」 / 맵 정리 다시 시도, called by requestReorganize after it set the meeting `reporting`. server.ts
   * sets it (meetings on only) to `reorganizeMeeting` (ai.ts, server.ts graph only: carry-in d); unset = not offered.
   */
  onReorganize?: (meetingId: string, scope: "all" | "map") => void;
  /** The final-pass queue, set by server.ts when meetings are on (shutdown stops it). */
  meetingQueue?: { kick(meetingId?: string): void; stop(): Promise<void> } | null;
  /** The mail worker (src/server/mail/worker.ts), set by server.ts when mail is configured (shutdown stops it). */
  mailWorker?: { stop(): Promise<void> } | null;
  /**
   * One per-map write queue for every server-side map writer (MCP tools and the meeting AI), set by server.ts when
   * meetings are on, so their writes to one map run one after another (carry-in e).
   */
  mapWrites?: KeyedQueue;
  /** AI clients and the credit-recheck timer, created on first use (src/server/ai/runtime.ts). */
  ai?: AiRuntime;
  /** Ends the DB pool if one was created (graceful shutdown). */
  closeDb?(): Promise<void>;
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
      meetingAudio: null,
      stt: null,
      meetingEvents,
      onRecordingFinished: () => {},
      get db() {
        return (db ??= createDb(process.env.DATABASE_URL));
      },
      async closeDb() {
        const pool = (db as { $client?: { end?: () => Promise<void> } } | undefined)?.$client;
        db = undefined;
        await pool?.end?.();
      },
    };
  }
  return globalThis.__mindmapRuntime;
}
