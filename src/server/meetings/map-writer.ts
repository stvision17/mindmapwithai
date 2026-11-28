import type { DB } from "@/server/db/client";
import type { CollabHandle } from "@/server/runtime";
import type { KeyedQueue } from "@/server/mcp/tools";
import type * as Y from "yjs";
import { FLAG_KEY } from "@/lib/mindmap/doc";
import { MAX_NOTE, MAX_TEXT } from "@/server/mcp/mapOps";
import { applyMeetingDelta, isAiOwned, type MapDelta } from "./map-delta";
import { meetingMapRow } from "./map";
import { renameSpeakerTokens, speakerNames } from "./speakers";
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

/**
 * After speakers are named (runtime.onSpeakersNamed, set in server.ts): whole-token `화자n` in the text and note of
 * AI-owned nodes only (isAiOwned: meeting-ai stamps; human, approved, W/MCP-authored and unstamped nodes keep their
 * text) becomes the name mapped for n; unmapped numbers stay. No AI call. Same path as writeMeetingMap: map row
 * checked before queueing and again before editMap, the shared per-map queue, the meeting-ai actor. An existing
 * `flag` is written again in the same transaction, so the rename does not clear the red. A text or note the rename
 * would take past MAX_TEXT/MAX_NOTE keeps its old value. Writes nothing when no
 * node changes. The report text is renamed by setSpeakerNames itself (DB only).
 */
export async function renameSpeakersInMap(deps: MapWriterDeps, meetingId: string): Promise<void> {
  const collab = deps.collab;
  if (!collab) return;
  const names = await speakerNames(deps.db, meetingId);
  if (!names.size) return;
  const row = await meetingMapRow(deps.db, meetingId);
  if (!row || row.deletedAt) return;
  await deps.mapWrites.run(row.id, async () => {
    const now = await meetingMapRow(deps.db, meetingId);
    if (!now || now.deletedAt || now.id !== row.id) return;
    await collab.editMap(row.id, { userId: MEETING_AI_USER_ID, kind: "ai" }, (doc) => {
      // plan first against the live doc, then write in one transaction that never throws
      const nodes = doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;
      const plan: { m: Y.Map<unknown>; text?: string; note?: string }[] = [];
      for (const m of nodes.values()) {
        if (!isAiOwned(m)) continue;
        const text = m.get("text");
        const note = m.get("note");
        const p: (typeof plan)[number] = { m };
        // M-3: a rename that would pass the limit is skipped for that field (never cut the text's tail)
        if (typeof text === "string") {
          const t = renameSpeakerTokens(text, names);
          if (t !== text && t.length <= MAX_TEXT) p.text = t;
        }
        if (typeof note === "string") {
          const n = renameSpeakerTokens(note, names);
          if (n !== note && n.length <= MAX_NOTE) p.note = n;
        }
        if (p.text !== undefined || p.note !== undefined) plan.push(p);
      }
      if (!plan.length) return;
      doc.transact(() => {
        for (const p of plan) {
          try {
            if (p.text !== undefined) {
              p.m.set("text", p.text);
              // the stamper clears a flag on a text change unless the flag is written in the same transaction
              const flag = p.m.get(FLAG_KEY) as { reason: string } | null | undefined;
              if (flag) p.m.set(FLAG_KEY, { ...flag });
            }
            if (p.note !== undefined) p.m.set("note", p.note);
          } catch (e) {
            console.error(`[meetings] ${meetingId} speaker rename skipped a node`, e);
          }
        }
      });
    });
  });
}
