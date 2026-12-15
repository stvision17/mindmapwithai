import { and, asc, eq, isNull, sql } from "drizzle-orm";
import * as Y from "yjs";
import { z } from "zod";
import type { DB } from "@/server/db/client";
import { comment, mapVersion, meeting, meetingReport, meetingSegment } from "@/server/db/schema";
import { addChild, FLAG_KEY, getTree, moveNode, SPAN_KEY } from "@/lib/mindmap/doc";
import { MAX_MAP_NODES, validText } from "@/server/mcp/mapOps";
import { EFFORT, SYSTEM_PROMPTS } from "@/server/ai/branch";
import { MAX_OUTLINE_CHARS, modelFor, runAiCall } from "@/server/ai/service";
import { currentState, insertVersion } from "@/server/services/versions";
import { publish } from "./events";
import { meetingMapRow } from "./map";
import { beforeFirstWrite } from "./map-writer";
import { materialsForPrompt } from "./materials";
import { attendeeNames, mmss, speakerLabel } from "./speakers";
import { MEETING_AI_USER_ID } from "./system-user";
import { AppError } from "@/server/errors";
import type { CompletionDropReason, CompletionResult, CompletionState } from "./types";
// a cycle with ai.ts (it calls runMapCompletion): these are only read inside functions, never at module load
import { FINAL_MAX_RETRIES, FINAL_TIMEOUT_MS, meetingOutline, type MeetingAiDeps } from "./ai";

/**
 * 맵 완성 (2단계): after the first final pass (and on 「자료로 다시 정리」) one `meeting_complete` call tidies the whole
 * meeting map with five ops (addCategory, move, merge, rename, reorder). Unlike the meeting delta it may move and
 * merge human nodes too (spec 5.3); the map is saved as the 「맵 완성 전 (자동 저장)」 version first, so 되돌리기 is a
 * plain version restore. server.ts module graph only (it calls editMap: tests/unit/meeting-map-graph.test.ts).
 */

export const COMPLETE_MAX_OPS = 80;
export const COMPLETE_MAX_CATEGORIES = 15;
/** Absorbed nodes per merge; each one counts toward COMPLETE_MAX_OPS (Fable M1). */
export const COMPLETE_MAX_ABSORB = 5;
/** The final transcript goes into the prompt while its lines stay under this; longer, the report stands in for it. */
export const COMPLETE_TRANSCRIPT_CHARS = 30_000;
export const COMPLETE_MATERIAL_CHARS = 20_000;
export const COMPLETE_MAX_TOKENS = 16_000;
export const COMPLETION_VERSION_LABEL = "맵 완성 전 (자동 저장)";
export const TRANSCRIPT_OMITTED = "transcript omitted: use the report";

/** The model's answer (wire: no constraints, every list required). `parent` of move = an id or an addCategory ref. */
export const CompleteOpsSchema = z.object({
  addCategory: z.array(z.object({ ref: z.string(), parent: z.string(), text: z.string() })),
  move: z.array(z.object({ id: z.string(), parent: z.string(), index: z.number().optional() })),
  merge: z.array(z.object({ keep: z.string(), absorb: z.array(z.string()), text: z.string().optional() })),
  rename: z.array(z.object({ id: z.string(), seen: z.string(), text: z.string() })),
  reorder: z.array(z.object({ parent: z.string(), ids: z.array(z.string()) })),
});
export type CompleteOps = z.infer<typeof CompleteOpsSchema>;

const norm = (s: string) => s.replace(/\s+/g, " ").trim();
type Span = { startMs: number; endMs: number };
const spanOf = (v: unknown): Span | null => {
  const s = v as Partial<Span> | null | undefined;
  return s && typeof s === "object" && Number.isFinite(s.startMs) && Number.isFinite(s.endMs) ? { startMs: s.startMs!, endMs: s.endMs! } : null;
};

/**
 * Applies map completion ops to the doc, one by one, in the order addCategory, move, merge, rename, reorder, all in one
 * transaction; each op is checked against the doc as it is at that moment and dropped alone when it fails:
 * - the root is never moved, absorbed, renamed or a merge's keep (`root`); a move into its own subtree is `cycle`;
 * - unknown ids (and parents that are neither an id nor an accepted addCategory ref) are `unknown-id`;
 * - a rename whose `seen` (whitespace-normalized) is not the current text is `stale`; a rename of anything but a
 *   category added or a merge keep applied in this run is `invalid` (spec 5.3);
 * - a merge whose keep is in absorb, an absorb that is an ancestor of keep, an id absorbed earlier, a repeated absorb
 *   or more than COMPLETE_MAX_ABSORB absorbs is `invalid`; one whose absorb subtrees hold a commented node
 *   (`o.commented`) is `has-comments` (R3: comments never move, so a version restore undoes everything); one whose
 *   absorb node carries content the outline never showed (a note, a link, an image, a check state) is `has-content`
 *   (nothing is carried over, so nothing hidden is deleted);
 * - a merge absorb or rename target edited after `o.readAt` (the outline the model saw was read then) is `stale`; a
 *   merge whose keep was edited after it is applied without its `text` (noted as op `merge-text`, `stale`);
 * - past COMPLETE_MAX_OPS applied ops (each absorbed node counts as one), or COMPLETE_MAX_CATEGORIES categories,
 *   `cap`; a full map, `map-full`.
 * A merge moves the absorb nodes' children under keep (their order, after keep's children), deletes the absorb nodes,
 * sets keep's text when given and keep's meetingSpan to the union of keep's and the absorbed spans (R8). Moves, reorders
 * and child moves write only `parentId` and `order` (R7: never color, flag or stamp keys). Rename and merge text write
 * an existing `flag` again in the same transaction, so the stamper keeps the red. Ops that change nothing (a move to
 * where the node already is, a rename to the same text, a reorder to the current order) write nothing and are not
 * counted. Never throws after its first write.
 */
export function applyMapCompletion(doc: Y.Doc, ops: CompleteOps, o: { commented: Set<string>; readAt?: number }): CompletionResult {
  const nodes = doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;
  const rootId = (doc.getMap("meta").get("rootId") as string | undefined) ?? null;
  const result: CompletionResult = { categories: 0, moved: 0, merged: 0, renamed: 0, reordered: 0, dropped: [] };
  const drop = (op: string, id: unknown, reason: CompletionDropReason) =>
    result.dropped.push({ op, ...(typeof id === "string" ? { id } : {}), reason });
  let applied = 0;
  const full = () => applied >= COMPLETE_MAX_OPS;

  const node = (id: unknown) => {
    const m = typeof id === "string" ? nodes.get(id) : undefined;
    return m instanceof Y.Map ? m : null;
  };
  const parentOf = (id: string): string | null => {
    const p = nodes.get(id)?.get("parentId");
    return typeof p === "string" ? p : null;
  };
  const isRoot = (id: string) => id === rootId || parentOf(id) === null;
  /** `a` is `b` or one of its ancestors. */
  const isAncestorOrSelf = (a: string, b: string) => {
    const seen = new Set<string>();
    for (let cur: string | null = b; cur !== null && !seen.has(cur); cur = parentOf(cur)) {
      if (cur === a) return true;
      seen.add(cur);
    }
    return false;
  };
  const childrenOf = (parent: string) =>
    [...nodes.entries()]
      .filter(([, m]) => m.get("parentId") === parent)
      .sort((x, y) => Number(x[1].get("order")) - Number(y[1].get("order")))
      .map(([id]) => id);
  /** The ids under `ids` (themselves included), from one children index of the doc as it is now. */
  const subtrees = (ids: string[]): string[] => {
    const kids = new Map<string, string[]>();
    nodes.forEach((m, id) => {
      const p = m.get("parentId");
      if (typeof p !== "string") return;
      const list = kids.get(p);
      if (list) list.push(id);
      else kids.set(p, [id]);
    });
    const out: string[] = [];
    const stack = [...ids];
    const seen = new Set<string>();
    while (stack.length) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      out.push(cur);
      stack.push(...(kids.get(cur) ?? []));
    }
    return out;
  };
  const cleanText = (t: unknown): string | null => {
    try {
      const v = validText(t).trim();
      return v ? v : null;
    } catch {
      return null;
    }
  };
  const setText = (m: Y.Map<unknown>, text: string) => {
    m.set("text", text);
    // the stamper clears a flag on a text change unless the flag is written in the same transaction
    const flag = m.get(FLAG_KEY) as { reason: string } | null | undefined;
    if (flag && typeof flag === "object") m.set(FLAG_KEY, { ...flag });
  };
  const safely = (what: string, fn: () => void): boolean => {
    try {
      fn();
      return true;
    } catch (e) {
      console.error(`[meetings] map completion ${what} failed`, e);
      return false;
    }
  };
  /** Edited after the outline was read (no `readAt`: never). */
  const editedSinceRead = (m: Y.Map<unknown>) => {
    const at = m.get("editedAt");
    return o.readAt !== undefined && typeof at === "number" && at > o.readAt;
  };
  const hasContent = (m: Y.Map<unknown>) => {
    const filled = (k: string) => typeof m.get(k) === "string" && (m.get(k) as string).trim() !== "";
    const checked = m.get("checked");
    return filled("note") || filled("link") || filled("path") || m.get("file") != null || filled("imageUrl") || (checked !== null && checked !== undefined);
  };
  const renamable = new Set<string>(); // categories added and merge keeps applied in this run (spec 5.3)
  const refs = new Map<string, string>(); // accepted addCategory ref -> new node id
  const seenRefs = new Set<string>();
  const resolve = (p: unknown): string | null => {
    if (typeof p !== "string") return null;
    if (refs.has(p)) return refs.get(p)!;
    return node(p) ? p : null;
  };

  doc.transact(() => {
    // ---- addCategory ------------------------------------------------------------------
    for (const a of ops.addCategory ?? []) {
      const ref = a?.ref;
      const dup = typeof ref !== "string" || !ref || seenRefs.has(ref) || !!node(ref);
      if (typeof ref === "string") seenRefs.add(ref);
      const parent = resolve(a?.parent);
      if (!parent) {
        drop("addCategory", ref, "unknown-id");
        continue;
      }
      const text = cleanText(a.text);
      if (dup || !text) {
        drop("addCategory", ref, "invalid");
        continue;
      }
      if (full() || result.categories >= COMPLETE_MAX_CATEGORIES) {
        drop("addCategory", ref, "cap");
        continue;
      }
      if (nodes.size >= MAX_MAP_NODES) {
        drop("addCategory", ref, "map-full");
        continue;
      }
      if (
        safely("addCategory", () => {
          const id = addChild(doc, parent, text);
          refs.set(ref, id);
          renamable.add(id);
        })
      ) {
        result.categories++;
        applied++;
      }
    }

    // ---- move -------------------------------------------------------------------------
    for (const mv of ops.move ?? []) {
      const id = mv?.id;
      if (!node(id)) {
        drop("move", id, "unknown-id");
        continue;
      }
      if (isRoot(id)) {
        drop("move", id, "root");
        continue;
      }
      const parent = resolve(mv.parent);
      if (!parent) {
        drop("move", id, "unknown-id");
        continue;
      }
      if (isAncestorOrSelf(id, parent)) {
        drop("move", id, "cycle");
        continue;
      }
      const index = typeof mv.index === "number" && Number.isInteger(mv.index) && mv.index >= 0 ? mv.index : null;
      if (parentOf(id) === parent) {
        // already there: only an index can change its place (as a reorder would)
        if (index === null) continue;
        const kids = childrenOf(parent);
        if (kids.indexOf(id) === Math.min(index, kids.length - 1)) continue;
      }
      if (full()) {
        drop("move", id, "cap");
        continue;
      }
      if (safely("move", () => moveNode(doc, id, parent, index ?? Number.MAX_SAFE_INTEGER))) {
        result.moved++;
        applied++;
      }
    }

    // ---- merge ------------------------------------------------------------------------
    const absorbed = new Set<string>();
    for (const mg of ops.merge ?? []) {
      const keep = mg?.keep;
      if (typeof keep === "string" && absorbed.has(keep)) {
        drop("merge", keep, "invalid");
        continue;
      }
      const keepNode = node(keep);
      if (!keepNode) {
        drop("merge", keep, "unknown-id");
        continue;
      }
      if (isRoot(keep)) {
        drop("merge", keep, "root");
        continue;
      }
      const list = Array.isArray(mg.absorb) ? mg.absorb : [];
      let reason: CompletionDropReason | null = list.length && list.length <= COMPLETE_MAX_ABSORB ? null : "invalid";
      let badId: unknown = keep;
      const taken = new Set<string>();
      for (const ab of reason ? [] : list) {
        if (typeof ab === "string" && (absorbed.has(ab) || taken.has(ab) || ab === keep)) reason = "invalid";
        else if (!node(ab)) reason = "unknown-id";
        else if (isRoot(ab)) reason = "root";
        else if (isAncestorOrSelf(ab, keep)) reason = "invalid";
        else if (hasContent(nodes.get(ab)!)) reason = "has-content";
        else if (editedSinceRead(nodes.get(ab)!)) reason = "stale";
        if (reason) {
          if (reason !== "invalid" && reason !== "root") badId = ab;
          break;
        }
        taken.add(ab);
      }
      const text = mg.text === undefined ? undefined : cleanText(mg.text);
      if (!reason && text === null) reason = "invalid";
      if (!reason && o.commented.size && subtrees(list).some((id) => o.commented.has(id))) reason = "has-comments";
      if (!reason && applied + list.length > COMPLETE_MAX_OPS) reason = "cap";
      if (reason) {
        drop("merge", badId, reason);
        continue;
      }
      const ok = safely("merge", () => {
        const spans = [keepNode.get(SPAN_KEY), ...list.map((ab) => nodes.get(ab)!.get(SPAN_KEY))].map(spanOf).filter((s): s is Span => !!s);
        for (const ab of list) for (const child of childrenOf(ab)) moveNode(doc, child, keep, Number.MAX_SAFE_INTEGER);
        for (const ab of list) {
          nodes.delete(ab);
          absorbed.add(ab);
        }
        if (typeof text === "string" && text !== keepNode.get("text")) {
          // a person retyped keep during the call: their text stays (the merge itself goes ahead)
          if (editedSinceRead(keepNode)) drop("merge-text", keep, "stale");
          else setText(keepNode, text);
        }
        if (spans.length) {
          const union = { startMs: Math.min(...spans.map((s) => s.startMs)), endMs: Math.max(...spans.map((s) => s.endMs)) };
          const cur = spanOf(keepNode.get(SPAN_KEY));
          if (!cur || cur.startMs !== union.startMs || cur.endMs !== union.endMs) keepNode.set(SPAN_KEY, union);
        }
      });
      if (ok) {
        result.merged++;
        applied += list.length;
        renamable.add(keep);
      }
    }

    // ---- rename -----------------------------------------------------------------------
    for (const rn of ops.rename ?? []) {
      // a category added in this run may be named by its ref
      const id = typeof rn?.id === "string" ? (refs.get(rn.id) ?? rn.id) : rn?.id;
      const m = node(id);
      if (!m) {
        drop("rename", id, "unknown-id");
        continue;
      }
      if (isRoot(id)) {
        drop("rename", id, "root");
        continue;
      }
      if (!renamable.has(id)) {
        drop("rename", id, "invalid");
        continue;
      }
      const cur = typeof m.get("text") === "string" ? (m.get("text") as string) : "";
      if (typeof rn.seen !== "string" || norm(rn.seen) !== norm(cur) || editedSinceRead(m)) {
        drop("rename", id, "stale");
        continue;
      }
      const text = cleanText(rn.text);
      if (!text) {
        drop("rename", id, "invalid");
        continue;
      }
      if (text === cur) continue;
      if (full()) {
        drop("rename", id, "cap");
        continue;
      }
      if (safely("rename", () => setText(m, text))) {
        result.renamed++;
        applied++;
      }
    }

    // ---- reorder ----------------------------------------------------------------------
    for (const ro of ops.reorder ?? []) {
      const parent = resolve(ro?.parent);
      if (!parent) {
        drop("reorder", ro?.parent, "unknown-id");
        continue;
      }
      const kids = childrenOf(parent);
      // ids may name addCategory refs created in this run, like the parent
      const resolved = (Array.isArray(ro.ids) ? ro.ids : []).map(resolve);
      if (resolved.some((id) => !id)) {
        drop("reorder", parent, "unknown-id");
        continue;
      }
      const ids = resolved as string[];
      if (!ids.length || new Set(ids).size !== ids.length || ids.some((id) => !kids.includes(id))) {
        drop("reorder", parent, "invalid");
        continue;
      }
      const next = [...ids, ...kids.filter((k) => !ids.includes(k))];
      if (next.every((id, k) => id === kids[k])) continue;
      if (full()) {
        drop("reorder", parent, "cap");
        continue;
      }
      const ok = safely("reorder", () => {
        next.forEach((id, k) => {
          const m = nodes.get(id)!;
          if (m.get("order") !== k + 1) m.set("order", k + 1);
        });
      });
      if (ok) {
        result.reordered++;
        applied++;
      }
    }
  });
  return result;
}

/** Every op count of a result (R-e: the version is dropped only when all of them, reorders included, are 0). */
export const completionChanged = (r: CompletionResult) => r.categories + r.moved + r.merged + r.renamed + r.reordered > 0;

/**
 * R2: the first final pass claims the map completion once (a conditional UPDATE; a meeting finalized before this
 * existed has a null `completion_ran_at` and a final report, and is never offered the claim: generateFinalReport claims
 * only on its first final pass). true = this caller runs it.
 */
export async function claimCompletion(db: DB, meetingId: string): Promise<boolean> {
  const r = await db
    .update(meetingReport)
    .set({ completionRanAt: new Date() })
    .where(and(eq(meetingReport.meetingId, meetingId), isNull(meetingReport.completionRanAt)))
    .returning({ id: meetingReport.meetingId });
  return r.length > 0;
}

/** 「자료로 다시 정리」 and 다시 시도: the completion ran (again) now. */
export async function markCompletionRan(db: DB, meetingId: string): Promise<void> {
  const at = new Date();
  await db.insert(meetingReport).values({ meetingId, completionRanAt: at }).onConflictDoUpdate({ target: meetingReport.meetingId, set: { completionRanAt: at } });
}

/**
 * Stores the outcome and publishes it. While a reorganize runs (`running`), it goes into the marker's `result`, which
 * the run's end (or a restart) makes the stored state.
 */
async function saveCompletion(db: DB, meetingId: string, completion: CompletionState): Promise<CompletionState> {
  const v = JSON.stringify(completion);
  await db
    .update(meetingReport)
    .set({
      completion: sql`CASE WHEN ${meetingReport.completion}->>'state' = 'running'
        THEN ${meetingReport.completion} || jsonb_build_object('result', ${v}::jsonb) ELSE ${v}::jsonb END`,
    })
    .where(eq(meetingReport.meetingId, meetingId));
  publish(meetingId, { type: "completion", completion });
  return completion;
}

/** The map's outline for the completion, or null when there is nothing to tidy (no root children) or it is too large. */
function outlineOf(state: Uint8Array, meetingId: string): string | null {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    let children = 0;
    try {
      children = getTree(doc).children.length;
    } catch {
      return null;
    }
    if (!children) return null;
    const outline = meetingOutline(doc);
    if (!outline) return null;
    if (outline.length > MAX_OUTLINE_CHARS) {
      console.warn(`[meetings] ${meetingId} meeting map too large for the map completion: skipped`);
      return null;
    }
    return outline;
  } finally {
    doc.destroy();
  }
}

/**
 * The meeting_complete prompt: `<map>`, `<report>`, `<transcript>` (the lines while their text stays under
 * COMPLETE_TRANSCRIPT_CHARS, else the TRANSCRIPT_OMITTED line) and `<materials>` (already fence-safe and cut: from
 * materialsForPrompt). Also used by scripts/meeting-real-check.ts (R11), so the check sends what the server sends.
 */
export function completionPrompt(p: { outline: string; report: unknown; lines: string[]; materials: string | null }): string {
  const transcript = p.lines.join("\n");
  return [
    `<map>\n${p.outline}\n</map>`,
    `<report>\n${JSON.stringify(p.report)}\n</report>`,
    transcript.length < COMPLETE_TRANSCRIPT_CHARS ? `<transcript>\n${transcript}\n</transcript>` : TRANSCRIPT_OMITTED,
    ...(p.materials ? [`<materials>\n${p.materials}\n</materials>`] : []),
    "The meeting is over: return the operations that tidy the whole map.",
  ].join("\n\n");
}

/**
 * 맵 완성 (2단계) of a meeting. null without a model call when there is nothing to do: no collab server, no creator
 * to bill, no final report, the meeting map missing, deleted, moved to another project (same rule as
 * schedule-review.ts) or without branches under its root. Otherwise one `meeting_complete` call (billed to the creator)
 * with `<map>` (meetingOutline), `<report>`, `<transcript>` (the final lines while under COMPLETE_TRANSCRIPT_CHARS, else
 * TRANSCRIPT_OMITTED) and `<materials>`; then, in the map's write-queue slot: the map row is checked again, the commented
 * node ids are read, the live state is saved as the COMPLETION_VERSION_LABEL version (R9; when that fails nothing is
 * applied), the ops are applied as meeting-ai, and the version is deleted again when nothing changed. The outcome is
 * saved to `meeting_report.completion` and published: nothing to do is `skipped` (no banner; a claimed completion
 * with no state at all reads as cut off by a restart), a model or other error before the apply `failed`. Once the
 * apply ran, an error in the store or the state save still gives `done` with the version (Fable S5); an editMap error
 * before any change deletes the version just made. `o.reached.model` is set when a model may have been reached (the
 * call answered, or failed with anything but an unbilled error): the caller gives its attempt back otherwise.
 * Never throws.
 */
export async function runMapCompletion(
  deps: MeetingAiDeps,
  meetingId: string,
  o: { reached?: { model: boolean } } = {},
): Promise<CompletionState | null> {
  const now = () => (deps.now ?? (() => new Date()))().toISOString();
  const reached = o.reached ?? { model: false };
  try {
    const out = await complete(deps, meetingId, now, reached);
    if (out) return out;
    return await saveCompletion(deps.db, meetingId, { state: "skipped", at: now() }).then(
      () => null,
      (e) => {
        console.error(`[meetings] ${meetingId} map completion state not saved`, e);
        return null;
      },
    );
  } catch (e) {
    console.error(`[meetings] ${meetingId} map completion failed`, e);
    return saveCompletion(deps.db, meetingId, { state: "failed", at: now() }).catch((e2) => {
      console.error(`[meetings] ${meetingId} map completion state not saved`, e2);
      return { state: "failed", at: now() } as const;
    });
  }
}

/** Errors runAiCall throws before any model is reached (as ai.ts isUnbilled). */
const unbilled = (e: unknown) =>
  e instanceof AppError &&
  (e.code === "AI_LIMIT" || e.code === "AI_EXHAUSTED" || e.code === "AI_UNAVAILABLE" || e.code === "FEATURE_OFF");

async function complete(
  deps: MeetingAiDeps,
  meetingId: string,
  now: () => string,
  reached: { model: boolean },
): Promise<CompletionState | null> {
  const { db, collab } = deps;
  if (!collab) return null;
  const [m] = await db.select().from(meeting).where(eq(meeting.id, meetingId)).limit(1);
  if (!m || m.deletedAt || !m.createdBy) return null;
  const [rep] = await db.select().from(meetingReport).where(eq(meetingReport.meetingId, meetingId)).limit(1);
  if (!rep?.final) return null;
  const row = await meetingMapRow(db, meetingId);
  if (!row || row.deletedAt || row.otherProject) return null;
  // the outline the model sees is read now: a node edited after this is not merged or renamed (Fable M1)
  const readAt = Date.now();
  const state = await currentState(db, collab, row.id);
  const outline = state ? outlineOf(state, meetingId) : null;
  if (!outline) return null;

  const segs = await db
    .select()
    .from(meetingSegment)
    .where(and(eq(meetingSegment.meetingId, meetingId), eq(meetingSegment.kind, "final")))
    .orderBy(asc(meetingSegment.seq));
  const nameOf = await attendeeNames(db, meetingId);
  const lines = segs.map((g, i) => {
    const who = speakerLabel(g.speaker, m.speakerMap, nameOf);
    return `${i + 1}. [${mmss(g.startMs)}${who ? ` ${who}` : ""}] ${norm(g.text)}`;
  });
  const materials = await materialsForPrompt(db, meetingId, COMPLETE_MATERIAL_CHARS);
  const prompt = completionPrompt({ outline, report: rep.final, lines, materials });

  const model = await modelFor(db, "meeting_complete");
  let ops: CompleteOps;
  try {
    ops = await runAiCall(deps, m.createdBy, "meeting_complete", (ai) =>
      ai.generate({
        feature: "meeting_complete",
        model,
        effort: EFFORT.meeting_complete,
        system: SYSTEM_PROMPTS.meeting_complete,
        prompt,
        schema: CompleteOpsSchema,
        maxTokens: COMPLETE_MAX_TOKENS,
        timeoutMs: FINAL_TIMEOUT_MS,
        maxRetries: FINAL_MAX_RETRIES,
      }),
    );
    reached.model = true;
  } catch (e) {
    if (!unbilled(e)) reached.model = true;
    console.error(`[meetings] ${meetingId} map completion call failed`, e);
    return saveCompletion(db, meetingId, { state: "failed", at: now() });
  }

  const out = await deps.mapWrites.run(row.id, async () => {
    const cur = await meetingMapRow(db, meetingId);
    if (!cur || cur.deletedAt || cur.otherProject || cur.meetingDeleted || cur.id !== row.id) return null;
    // an adopted map in 직접 정리 mode gets its first meeting write here: 회의 전 version and span reset first
    await beforeFirstWrite(deps, collab, meetingId, row.id);
    const commented = new Set(
      (await db.selectDistinct({ nodeId: comment.nodeId }).from(comment).where(eq(comment.mapId, row.id))).map((c) => c.nodeId),
    );
    const snapshot = await currentState(db, collab, row.id);
    if (!snapshot) return null;
    const version = await insertVersion(db, { mapId: row.id, createdBy: MEETING_AI_USER_ID, label: COMPLETION_VERSION_LABEL, snapshot });
    let result: CompletionResult = { categories: 0, moved: 0, merged: 0, renamed: 0, reordered: 0, dropped: [] };
    let applied = false;
    try {
      await collab.editMap(row.id, { userId: MEETING_AI_USER_ID, kind: "ai" }, (doc) => {
        applied = true;
        result = applyMapCompletion(doc, ops, { commented, readAt });
      });
    } catch (e) {
      // before the apply: nothing changed, so the version just made goes again; after it (the store): the live map
      // is changed, so the outcome is `done` with the version (Fable S5)
      if (!applied) {
        await db.delete(mapVersion).where(eq(mapVersion.id, version.id)).catch((e2) => console.error(`[meetings] ${meetingId} version not removed`, e2));
        throw e;
      }
      console.error(`[meetings] ${meetingId} map completion store failed after the apply`, e);
    }
    const changed = completionChanged(result);
    if (!changed) await db.delete(mapVersion).where(eq(mapVersion.id, version.id)).catch((e) => console.error(`[meetings] ${meetingId} unused version not removed`, e));
    return { result, versionId: changed ? version.id : null };
  });
  if (!out) return null;
  const { result, versionId } = out;
  if (result.dropped.length) console.info(`[meetings] ${meetingId} map completion dropped ${result.dropped.length} op(s)`, JSON.stringify(result.dropped.slice(0, 20)));
  const done: CompletionState = {
    state: "done",
    versionId,
    categories: result.categories,
    moved: result.moved,
    merged: result.merged,
    renamed: result.renamed,
    reordered: result.reordered,
    at: now(),
  };
  // the map is changed now: a failed save is tried once more, and never turns into `failed` (Fable S5)
  for (let i = 0; ; i++) {
    try {
      return await saveCompletion(db, meetingId, done);
    } catch (e) {
      console.error(`[meetings] ${meetingId} map completion state not saved${i ? "" : ": retrying"}`, e);
      if (i) return done;
    }
  }
}
