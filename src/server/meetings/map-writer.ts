import type { DB } from "@/server/db/client";
import type { CollabHandle } from "@/server/runtime";
import type { KeyedQueue } from "@/server/mcp/tools";
import { applyMeetingDelta, type MapDelta } from "./map-delta";
import { meetingMapRow } from "./map";
import { MEETING_AI_USER_ID } from "./system-user";
import type { DeltaResult } from "./types";

/**
 * The only caller of editMap for meeting map refreshes. server.ts module graph only (carry-in d): Next routes
 * never import this file (tests/unit/meeting-map-graph.test.ts).
 */
export interface MapWriterDeps {
  db: DB;
  collab: CollabHandle | null;
  /** Shared with the MCP handler (carry-in e): writes to one map run one at a time. */
  mapWrites: KeyedQueue;
}

/**
 * Applies a meeting AI delta to the meeting's map as the `meeting-ai` actor, through the shared per-map queue.
 * The map row is checked before queueing and again right before editMap (design-map Task 4 binding: a missing
 * or trashed map is never loaded). All op checks run inside the editMap fn against the live doc
 * (applyMeetingDelta), which never throws after its first write. null = no map, map deleted, or no collab server.
 */
export async function writeMeetingMap(
  deps: MapWriterDeps,
  meetingId: string,
  delta: MapDelta,
  o: { lineSpans: { startMs: number; endMs: number }[]; mode: "live" | "final" },
): Promise<DeltaResult | null> {
  const collab = deps.collab;
  if (!collab) return null;
  const row = await meetingMapRow(deps.db, meetingId);
  if (!row || row.deletedAt) return null;
  return deps.mapWrites.run(row.id, async () => {
    const now = await meetingMapRow(deps.db, meetingId);
    if (!now || now.deletedAt || now.id !== row.id) return null;
    let result: DeltaResult | null = null;
    await collab.editMap(row.id, { userId: MEETING_AI_USER_ID, kind: "ai" }, (doc) => {
      // an empty document (no root) has nothing to grow from: applyMeetingDelta drops every op
      result = applyMeetingDelta(doc, delta, o);
    });
    return result;
  });
}
