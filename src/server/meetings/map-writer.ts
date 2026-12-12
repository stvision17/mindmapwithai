import { and, eq, isNull } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { meeting } from "@/server/db/schema";
import { currentState, insertVersion } from "@/server/services/versions";
import type { CollabHandle } from "@/server/runtime";
import type { KeyedQueue } from "@/server/mcp/tools";
import type * as Y from "yjs";
import { FLAG_KEY, SPAN_KEY } from "@/lib/mindmap/doc";
import { MAX_NOTE, MAX_TEXT } from "@/server/mcp/mapOps";
import { applyMeetingDelta, isAiOwned, type MapDelta } from "./map-delta";
import { meetingMapRow } from "./map";
import { countTerm, replaceTerm } from "./review-merge";
import { renameSpeakerTokens, speakerNames } from "./speakers";
import { MEETING_AI_USER_ID } from "./system-user";
import type { DeltaResult, TermChange } from "./types";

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
  // a map moved to another project is no meeting map any more (same rule as schedules, terms and the completion)
  if (!row || row.deletedAt || row.otherProject) return null;
  return deps.mapWrites.run(row.id, async () => {
    const now = await meetingMapRow(deps.db, meetingId);
    if (!writable(now, row.id)) return null;
    await beforeFirstWrite(deps, collab, meetingId, row.id);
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
  if (!row || row.deletedAt || row.otherProject) return;
  await deps.mapWrites.run(row.id, async () => {
    const now = await meetingMapRow(deps.db, meetingId);
    if (!writable(now, row.id)) return;
    await beforeFirstWrite(deps, collab, meetingId, row.id);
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

/**
 * Rewrites node texts and notes of the meeting map for the 🟣 term review: `next(nodeId, field, value)` gives the new
 * value or null. Same path as writeMeetingMap (map row checked before queueing and again inside the shared per-map
 * queue); a map moved to another project is left alone. Two editMaps: AI-owned nodes (isAiOwned) as `meeting-ai`, so they stay AI-owned; every other node as the
 * person (`{ userId, kind: "ai" }`: stamped with their id, so a human node never becomes AI-owned and keeps its
 * protection). Each plans against the doc it gets, then writes in one transaction that never throws; an existing
 * `flag` is written again with a text change (the stamper would clear it). A value past MAX_TEXT/MAX_NOTE is skipped.
 * Answers the changes written (key `${nodeId}:text|note`); [] with no collab server or no live map.
 */
async function rewriteNodeFields(
  deps: MapWriterDeps,
  meetingId: string,
  userId: string,
  next: (nodeId: string, field: "text" | "note", value: string) => string | null,
): Promise<TermChange[]> {
  const collab = deps.collab;
  if (!collab) return [];
  // a map moved to another project is not the meeting's to write any more (same rule as schedule-review.ts)
  const row = await meetingMapRow(deps.db, meetingId);
  if (!row || row.deletedAt || row.otherProject) return [];
  return deps.mapWrites.run(row.id, async () => {
    const now = await meetingMapRow(deps.db, meetingId);
    if (!writable(now, row.id)) return [];
    await beforeFirstWrite(deps, collab, meetingId, row.id);
    const changes: TermChange[] = [];
    for (const [actor, aiOwned] of [[MEETING_AI_USER_ID, true], [userId, false]] as const) {
      await collab.editMap(row.id, { userId: actor, kind: "ai" }, (doc) => {
        const nodes = doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;
        const plan: { m: Y.Map<unknown>; key: string; field: "text" | "note"; before: string; after: string }[] = [];
        for (const [id, m] of nodes.entries()) {
          if (isAiOwned(m) !== aiOwned) continue;
          for (const field of ["text", "note"] as const) {
            const value = m.get(field);
            if (typeof value !== "string") continue;
            const after = next(id, field, value);
            if (after === null || after === value || after.length > (field === "text" ? MAX_TEXT : MAX_NOTE)) continue;
            plan.push({ m, key: `${id}:${field}`, field, before: value, after });
          }
        }
        if (!plan.length) return;
        doc.transact(() => {
          for (const p of plan) {
            try {
              p.m.set(p.field, p.after);
              if (p.field === "text") {
                const flag = p.m.get(FLAG_KEY) as { reason: string } | null | undefined;
                if (flag) p.m.set(FLAG_KEY, { ...flag });
              }
              changes.push({ key: p.key, before: p.before, after: p.after });
            } catch (e) {
              console.error(`[meetings] ${meetingId} term skipped a node`, e);
            }
          }
        });
      });
    }
    return changes;
  });
}

/** 🟣 term accepted: `from` → `to` in every node text and note of the meeting map (exact substring, replaceTerm). */
export function applyTermInMap(deps: MapWriterDeps, meetingId: string, userId: string, from: string, to: string): Promise<TermChange[]> {
  return rewriteNodeFields(deps, meetingId, userId, (_id, _field, value) => (countTerm(value, from, to) ? replaceTerm(value, from, to) : null));
}

/** 🟣 term reverted: each recorded node change whose field still holds its `after` gets its `before` back. */
export async function revertTermInMap(deps: MapWriterDeps, meetingId: string, userId: string, changes: TermChange[]): Promise<void> {
  if (!changes.length) return;
  const byKey = new Map(changes.map((c) => [c.key, c]));
  await rewriteNodeFields(deps, meetingId, userId, (id, field, value) => {
    const c = byKey.get(`${id}:${field}`);
    return c && value === c.after ? c.before : null;
  });
}

export const ADOPT_VERSION_LABEL = "회의 전 (자동 저장)";

/** The in-queue recheck: the same live map, not trashed or moved, and the meeting not deleted (an adopted map outlives it). */
function writable(now: Awaited<ReturnType<typeof meetingMapRow>>, mapId: string): boolean {
  return !!now && !now.deletedAt && !now.otherProject && !now.meetingDeleted && now.id === mapId;
}

/**
 * 음성회의로 전환: before the meeting's first write to an adopted map (delta, speaker rename or term), saves the map as
 * it was, then clears the spans left by an earlier meeting's recording, then marks it done. Runs inside the per-map
 * queue, so writes of one meeting never race here. A failed save throws: the write does not happen without it.
 */
export async function beforeFirstWrite(deps: MapWriterDeps, collab: CollabHandle, meetingId: string, mapId: string): Promise<void> {
  const [m] = await deps.db
    .select({ adopted: meeting.mapAdopted, at: meeting.adoptSnapshotAt })
    .from(meeting)
    .where(eq(meeting.id, meetingId))
    .limit(1);
  if (!m?.adopted || m.at) return;
  const snapshot = await currentState(deps.db, collab, mapId);
  if (snapshot) await insertVersion(deps.db, { mapId, createdBy: MEETING_AI_USER_ID, label: ADOPT_VERSION_LABEL, snapshot });
  await collab.editMap(mapId, { userId: MEETING_AI_USER_ID, kind: "ai" }, (doc) => {
    for (const n of (doc.getMap("nodes") as Y.Map<Y.Map<unknown>>).values()) if (n.has(SPAN_KEY)) n.delete(SPAN_KEY);
  });
  await deps.db.update(meeting).set({ adoptSnapshotAt: new Date() }).where(and(eq(meeting.id, meetingId), isNull(meeting.adoptSnapshotAt)));
}
