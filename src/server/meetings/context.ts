import { and, asc, desc, eq, gt, isNull, lt } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { meeting, meetingSegment } from "@/server/db/schema";
import type { TreeNode } from "@/lib/mindmap/doc";
import { isLongText } from "@/lib/mindmap/editRules";
import { findInTree } from "@/lib/mindmap/outline";
import { meetingsEnabled } from "./flag";
import { getMeetingAccessByUserId } from "./service";
import { attendeeNames, mmss, speakerLabel } from "./speakers";

/**
 * The transcript context of AI 정리하기 (W) on a meeting-map node. DB only: reached from the Next-bundled AI route
 * (ai/service.ts), so it never imports the meeting AI or the map writer (carry-in d).
 */

/** Padding around the branch's transcript span. */
export const CONTEXT_PAD_MS = 15_000;
/** Most transcript characters sent with one W (lines nearest the selected node's own span are kept). */
export const MAX_CONTEXT_CHARS = 6_000;

type Span = { startMs: number; endMs: number };

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** Distance (ms) from a segment to a span: 0 when they overlap. */
const distance = (g: Span, s: Span) => Math.max(0, s.startMs - g.endMs, g.startMs - s.endMs);

/**
 * The meeting transcript for W on `nodeId`, or null (plain organize, unchanged) unless all of these hold:
 * meetings are enabled; a non-deleted meeting has this map; `userId` may view that meeting (project member or
 * admin: a person invited to the map alone gets no transcript); and the target branch has a `meetingSpan`.
 *
 * - Target: the selected node when it has children or long text; otherwise its parent, so a single fixed leaf is
 *   re-organized with its siblings (design "주변 가지까지"). A leaf whose parent is the root or has long text gets
 *   null (rulings 6/7). Several meetings on one map (not expected): the newest one.
 * - Span: the union of `meetingSpan` over the target and its descendants, ±15 s. Spans come only from `tree` (the
 *   live doc the server loaded), never from the client.
 * - Segments: `final` when the meeting has any, else `live`, overlapping the span; `[mm:ss 이름] text` (live:
 *   `[mm:ss] text`), at most 6,000 characters, keeping the lines nearest the selected node's own span (the target
 *   span when the selected node has none), then in time order. A line that does not fit is skipped, not the rest.
 */
export async function meetingContextFor(
  db: DB,
  userId: string,
  mapId: string,
  tree: TreeNode,
  nodeId: string,
): Promise<{ targetId: string; transcript: string; editedId: string } | null> {
  if (!meetingsEnabled()) return null;
  const selected = findInTree(tree, nodeId)?.node;
  if (!selected) return null;
  let target = selected;
  if (!selected.children.length && !isLongText(selected.text)) {
    const parent = selected.parentId ? findInTree(tree, selected.parentId)?.node : undefined;
    // rulings 6/7: never the root (that would regroup the whole map) and never a long-text parent (that would
    // split the parent instead of tidying around the leaf): no meeting context, plain W
    if (!parent || !parent.parentId || isLongText(parent.text)) return null;
    target = parent;
  }
  const spans: Span[] = [];
  const walk = (n: TreeNode) => {
    if (n.meetingSpan) spans.push(n.meetingSpan);
    n.children.forEach(walk);
  };
  walk(target);
  if (!spans.length) return null;

  const [m] = await db
    .select({ id: meeting.id, mapAdopted: meeting.mapAdopted, adoptSnapshotAt: meeting.adoptSnapshotAt })
    .from(meeting)
    .where(and(eq(meeting.mapId, mapId), isNull(meeting.deletedAt)))
    .orderBy(desc(meeting.createdAt), desc(meeting.id))
    .limit(1);
  if (!m) return null;
  // an adopted map keeps spans of an earlier meeting until the meeting AI first writes (it clears them then)
  if (m.mapAdopted && !m.adoptSnapshotAt) return null;
  const access = await getMeetingAccessByUserId(db, userId, m.id);
  if (!access) return null;

  const lo = Math.min(...spans.map((s) => s.startMs)) - CONTEXT_PAD_MS;
  const hi = Math.max(...spans.map((s) => s.endMs)) + CONTEXT_PAD_MS;
  const [anyFinal] = await db
    .select({ id: meetingSegment.id })
    .from(meetingSegment)
    .where(and(eq(meetingSegment.meetingId, m.id), eq(meetingSegment.kind, "final")))
    .limit(1);
  const kind = anyFinal ? "final" : "live";
  const segs = await db
    .select()
    .from(meetingSegment)
    .where(
      and(eq(meetingSegment.meetingId, m.id), eq(meetingSegment.kind, kind), gt(meetingSegment.endMs, lo), lt(meetingSegment.startMs, hi)),
    )
    .orderBy(asc(meetingSegment.startMs), asc(meetingSegment.seq));
  if (!segs.length) return null;

  const nameOf = kind === "final" ? await attendeeNames(db, m.id) : new Map<string, string>();
  const speakerMap = access.meeting.speakerMap;
  const lineOf = (g: (typeof segs)[number]) => {
    const who = kind === "final" ? speakerLabel(g.speaker, speakerMap, nameOf) : null;
    return `[${mmss(g.startMs)}${who ? ` ${who}` : ""}] ${oneLine(g.text)}`;
  };
  const focus: Span = selected.meetingSpan ?? { startMs: lo + CONTEXT_PAD_MS, endMs: hi - CONTEXT_PAD_MS };
  const nearest = segs.map((g, i) => ({ i, d: distance(g, focus), line: lineOf(g) })).sort((a, b) => a.d - b.d || a.i - b.i);
  const kept: typeof nearest = [];
  let chars = 0;
  for (const x of nearest) {
    const add = x.line.length + (kept.length ? 1 : 0);
    if (chars + add > MAX_CONTEXT_CHARS) continue; // an oversized line is skipped; shorter, farther lines may still fit
    kept.push(x);
    chars += add;
  }
  if (!kept.length) return null;
  const transcript = kept.sort((a, b) => a.i - b.i).map((x) => x.line).join("\n");
  return { targetId: target.id, transcript, editedId: selected.id };
}
