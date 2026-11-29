import * as Y from "yjs";
import { z } from "zod";
import { addChild, FLAG_KEY, SPAN_KEY, updateNode } from "@/lib/mindmap/doc";
import { MAX_MAP_NODES, MAX_NOTE, validText } from "@/server/mcp/mapOps";
import { MEETING_AI_USER_ID } from "./system-user";
import type { DeltaDropReason, DeltaResult } from "./types";

const Lines = z.tuple([z.number(), z.number()]);

/**
 * A meeting AI's change to the meeting map. There is deliberately no move or reorder op
 * (churn guard): existing nodes keep their `parentId` and `order`. The schema checks only the
 * shape; `applyMeetingDelta` validates each op on its own, so one bad op never sinks the rest.
 */
export const MapDeltaSchema = z.object({
  /** `parent` = an existing node id or the `ref` of an earlier add. */
  add: z
    .array(
      z.object({
        ref: z.string(),
        parent: z.string(),
        text: z.string(),
        note: z.string().optional(),
        lines: Lines,
        flag: z.string().optional(),
      }),
    )
    .default([]),
  /** `seen` = the text the AI was shown. */
  rewrite: z
    .array(
      z.object({
        id: z.string(),
        seen: z.string(),
        text: z.string().optional(),
        note: z.string().optional(),
        lines: Lines.optional(),
      }),
    )
    .default([]),
  remove: z.array(z.object({ id: z.string(), seen: z.string() })).default([]),
  /** reason null = clear the flag. */
  flags: z.array(z.object({ id: z.string(), reason: z.string().nullable() })).default([]),
});
export type MapDelta = z.infer<typeof MapDeltaSchema>;

export const DELTA_CAPS = {
  live: { add: 15, rewrite: 5, remove: 2, flags: 10 },
  final: { add: 60, rewrite: 30, remove: 10, flags: 30 },
} as const;
/** Largest subtree a remove may delete, the target included. */
export const REMOVE_MAX_SUBTREE = { live: 5, final: 20 } as const;
/** Adds may nest this many levels below the existing node they hang from. */
const MAX_ADD_DEPTH = 3;
export const MAX_FLAG_REASON = 200;

/**
 * The protection rule: the periodic AI may rewrite, delete or flag a node only when it is
 * AI-owned, i.e. last stamped `ai` by the meeting AI itself. Human, unstamped and the root,
 * and ai nodes written by anyone else (MCP Claude, a person's W/Q/E apply) are protected.
 */
export function isAiOwned(m: Y.Map<unknown>): boolean {
  return m.get("editedKind") === "ai" && m.get("editedBy") === MEETING_AI_USER_ID;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

type Span = { startMs: number; endMs: number };

/**
 * Applies a meeting AI delta to the live doc under the protection rule. Call inside the
 * meeting AI's editMap fn (actor meeting-ai), so the stamper stamps what it writes.
 *
 * Plan: every op is checked against the live doc first (validity, then caps, which count only
 * valid ops). Write: only accepted ops, in one transaction, never throwing (Yjs has no
 * rollback). Ops are planned in the order add, rewrite, remove, flag.
 *
 * Choices beyond the brief: the root is also never rewritten or flagged (`root`); a remove
 * whose subtree holds the parent of an accepted add, a repeated target, or a flag on a node
 * removed in this delta is `invalid`; adds whose parent ref was dropped are `unknown-id`.
 * Flags carried on adds count against `caps.flags` first; past the cap the add stays and its
 * flag is dropped (`{ op: "flag", reason: "cap" }`). An add's flag reason is cut to 200
 * characters, and an empty one means no flag. A `flags[]` reason is cut the same way; an empty
 * one is `invalid` (null is the way to clear). An add whose text (whitespace-normalized) repeats a
 * sibling's under the same parent, existing or added in this delta, is `duplicate`.
 */
export function applyMeetingDelta(
  doc: Y.Doc,
  delta: MapDelta,
  o: { lineSpans: Span[]; mode: "live" | "final" },
): DeltaResult {
  const nodes = doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;
  const rootId = (doc.getMap("meta").get("rootId") as string | undefined) ?? null;
  const caps = DELTA_CAPS[o.mode];
  const result: DeltaResult = { added: 0, rewritten: 0, removed: 0, flagged: 0, dropped: [] };
  const drop = (op: string, id: string | undefined, reason: DeltaDropReason) => result.dropped.push({ op, id, reason });

  // children index of the live doc (parentId -> child ids)
  const kids = new Map<string, string[]>();
  nodes.forEach((m, id) => {
    const p = m.get("parentId");
    if (typeof p !== "string") return;
    const list = kids.get(p);
    if (list) list.push(id);
    else kids.set(p, [id]);
  });
  const subtree = (id: string): string[] => {
    const seen = new Set<string>();
    const stack = [id];
    while (stack.length) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const c of kids.get(cur) ?? []) stack.push(c);
    }
    return [...seen];
  };
  const liveText = (m: Y.Map<unknown>) => {
    const t = m.get("text");
    return typeof t === "string" ? t : "";
  };
  const liveNote = (m: Y.Map<unknown>) => {
    const t = m.get("note");
    return typeof t === "string" ? t : "";
  };
  const spanOf = (lines: unknown): Span | null => {
    if (!Array.isArray(lines) || lines.length !== 2) return null;
    const [from, to] = lines;
    if (!Number.isInteger(from) || !Number.isInteger(to)) return null;
    if (from < 1 || from > to || to > o.lineSpans.length) return null;
    const a = o.lineSpans[from - 1];
    const b = o.lineSpans[to - 1];
    if (!a || !b || !Number.isFinite(a.startMs) || !Number.isFinite(b.endMs)) return null;
    return { startMs: a.startMs, endMs: b.endMs };
  };
  const cleanText = (t: unknown): string | null => {
    try {
      const v = validText(t).trim();
      return v ? v : null;
    } catch {
      return null;
    }
  };
  const okNote = (n: unknown) => n === undefined || (typeof n === "string" && n.length <= MAX_NOTE);
  /** A flag reason, trimmed and cut to MAX_FLAG_REASON (like an add's); null when empty or not a string. */
  const cleanReason = (r: unknown): string | null => {
    if (typeof r !== "string") return null;
    const v = r.trim().slice(0, MAX_FLAG_REASON).trim();
    return v ? v : null;
  };
  const sameSpan = (a: unknown, b: Span) => {
    const x = a as Partial<Span> | null | undefined;
    return !!x && typeof x === "object" && x.startMs === b.startMs && x.endMs === b.endMs;
  };
  /** The shared target checks of rewrite and remove (and flag on an existing node). */
  const target = (id: unknown, seen: unknown): { m: Y.Map<unknown> } | DeltaDropReason => {
    const m = typeof id === "string" ? nodes.get(id) : undefined;
    if (!(m instanceof Y.Map)) return "unknown-id";
    if (id === rootId || m.get("parentId") === null || m.get("parentId") === undefined) return "root";
    if (!isAiOwned(m)) return "protected";
    if (seen !== undefined && (typeof seen !== "string" || norm(liveText(m)) !== norm(seen))) return "stale";
    return { m };
  };

  // ---- plan: adds -------------------------------------------------------------------
  type PlannedAdd = { ref: string; parent: { id: string } | { ref: string }; text: string; note?: string; span: Span; flag?: string };
  const adds: PlannedAdd[] = [];
  const refDepth = new Map<string, number>(); // accepted ref -> depth below its existing ancestor
  const addParents = new Set<string>(); // existing nodes that receive an accepted add
  const seenRefs = new Set<string>();
  let nodeCount = nodes.size;
  let flagSlots = 0; // flags written by this delta (add flags first), against caps.flags
  const siblingTexts = new Map<string, Set<string>>(); // parent (id:/ref:) -> normalized child texts
  for (const a of delta.add ?? []) {
    const ref = a?.ref;
    const dup = typeof ref !== "string" || !ref || seenRefs.has(ref) || nodes.has(ref);
    if (typeof ref === "string") seenRefs.add(ref);
    let parent: PlannedAdd["parent"] | null = null;
    let depth = 0;
    if (typeof a?.parent === "string" && refDepth.has(a.parent)) {
      parent = { ref: a.parent };
      depth = refDepth.get(a.parent)! + 1;
    } else if (typeof a?.parent === "string" && nodes.get(a.parent) instanceof Y.Map) {
      parent = { id: a.parent };
      depth = 1;
    }
    if (!parent) {
      drop("add", ref, "unknown-id");
      continue;
    }
    const text = cleanText(a.text);
    const span = spanOf(a.lines);
    if (dup || !text || !span || !okNote(a.note) || depth > MAX_ADD_DEPTH) {
      drop("add", ref, "invalid");
      continue;
    }
    // the same label twice under one parent is never added (a re-run of the final pass must not append copies)
    const parentKey = "id" in parent ? `id:${parent.id}` : `ref:${parent.ref}`;
    let siblings = siblingTexts.get(parentKey);
    if (!siblings) {
      siblings = new Set("id" in parent ? (kids.get(parent.id) ?? []).map((k) => norm(liveText(nodes.get(k)!))) : []);
      siblingTexts.set(parentKey, siblings);
    }
    if (siblings.has(norm(text))) {
      drop("add", ref, "duplicate");
      continue;
    }
    if (adds.length >= caps.add) {
      drop("add", ref, "cap");
      continue;
    }
    if (nodeCount >= MAX_MAP_NODES) {
      drop("add", ref, "map-full");
      continue;
    }
    nodeCount++;
    siblings.add(norm(text));
    // A bad flag reason never costs the add (ruling 2): too long is cut, empty means no flag.
    // Over the shared flags cap (ruling 1) the add stays and only its flag is dropped.
    let flag = typeof a.flag === "string" ? a.flag.trim().slice(0, MAX_FLAG_REASON).trim() : "";
    if (flag && flagSlots >= caps.flags) {
      drop("flag", ref, "cap");
      flag = "";
    }
    if (flag) flagSlots++;
    adds.push({ ref, parent, text, note: a.note, span, flag: flag || undefined });
    refDepth.set(ref, depth);
    if ("id" in parent) addParents.add(parent.id);
  }

  // ---- plan: rewrites ---------------------------------------------------------------
  type PlannedRewrite = { m: Y.Map<unknown>; patch: { text?: string; note?: string }; span: Span | null };
  // A rewrite whose lines differ from the stored meetingSpan writes the span, even with no text or note change (F5).
  const rewrites: PlannedRewrite[] = [];
  const rewritten = new Set<string>();
  const textRewritten = new Set<string>(); // accepted rewrites that change the text
  for (const r of delta.rewrite ?? []) {
    const t = target(r?.id, r?.seen ?? null);
    if (typeof t === "string") {
      drop("rewrite", r?.id, t);
      continue;
    }
    const text = r.text === undefined ? undefined : cleanText(r.text);
    const span = r.lines === undefined ? null : spanOf(r.lines);
    if (rewritten.has(r.id) || text === null || !okNote(r.note) || (r.lines !== undefined && !span)) {
      drop("rewrite", r.id, "invalid");
      continue;
    }
    rewritten.add(r.id);
    const patch: { text?: string; note?: string } = {};
    if (text !== undefined && text !== liveText(t.m)) patch.text = text;
    if (r.note !== undefined && r.note !== liveNote(t.m)) patch.note = r.note;
    const newSpan = span && !sameSpan(t.m.get(SPAN_KEY), span) ? span : null;
    if (!Object.keys(patch).length && !newSpan) continue; // unchanged: write nothing (not counted, no cap slot)
    if (rewrites.length >= caps.rewrite) {
      drop("rewrite", r.id, "cap");
      continue;
    }
    rewrites.push({ m: t.m, patch, span: newSpan });
    if (patch.text !== undefined) textRewritten.add(r.id);
  }

  // ---- plan: removes ----------------------------------------------------------------
  const removes: string[] = [];
  const doomed = new Set<string>();
  const maxSubtree = REMOVE_MAX_SUBTREE[o.mode];
  for (const r of delta.remove ?? []) {
    const t = target(r?.id, r?.seen ?? null);
    if (typeof t === "string") {
      drop("remove", r?.id, t);
      continue;
    }
    const sub = subtree(r.id);
    if (!sub.every((id) => id === r.id || (nodes.get(id) instanceof Y.Map && isAiOwned(nodes.get(id)!)))) {
      drop("remove", r.id, "protected-descendant");
      continue;
    }
    if (sub.length > maxSubtree) {
      drop("remove", r.id, "too-large");
      continue;
    }
    if (doomed.has(r.id) || sub.some((id) => addParents.has(id))) {
      drop("remove", r.id, "invalid");
      continue;
    }
    if (removes.length >= caps.remove) {
      drop("remove", r.id, "cap");
      continue;
    }
    removes.push(r.id);
    for (const id of sub) doomed.add(id);
  }

  // ---- plan: flags ------------------------------------------------------------------
  type PlannedFlag = { target: { m: Y.Map<unknown> } | { ref: string }; reason: string | null };
  const flags: PlannedFlag[] = [];
  const flagged = new Set<string>();
  for (const f of delta.flags ?? []) {
    const id = f?.id;
    let tgt: PlannedFlag["target"];
    if (typeof id === "string" && refDepth.has(id)) {
      tgt = { ref: id };
    } else {
      const t = target(id, undefined);
      if (typeof t === "string") {
        drop("flag", id, t);
        continue;
      }
      tgt = t;
    }
    const reason = f.reason === null ? null : cleanReason(f.reason);
    if (flagged.has(id) || doomed.has(id) || (f.reason !== null && reason === null)) {
      drop("flag", id, "invalid");
      continue;
    }
    flagged.add(id);
    // An accepted text rewrite makes the stamper clear the flag unless this delta writes it
    // again, so a re-flag with the same reason is not a no-op then (F1).
    if ("m" in tgt && !textRewritten.has(id)) {
      // unchanged (clearing an absent flag, or the same reason again): write nothing, no cap slot
      const cur = tgt.m.get(FLAG_KEY) as { reason?: unknown } | undefined;
      const curReason = cur && typeof cur === "object" && typeof cur.reason === "string" ? cur.reason : null;
      if (reason === null ? !tgt.m.has(FLAG_KEY) : curReason === reason) continue;
    }
    if (flagSlots >= caps.flags) {
      drop("flag", id, "cap");
      continue;
    }
    flagSlots++;
    flags.push({ target: tgt, reason });
  }

  // ---- write: accepted ops only, never throwing ---------------------------------------
  const safely = (what: string, fn: () => void): boolean => {
    try {
      fn();
      return true;
    } catch (e) {
      console.error(`[meetings] map delta ${what} failed`, e);
      return false;
    }
  };
  doc.transact(() => {
    const refIds = new Map<string, string>();
    for (const a of adds) {
      const parentId = "id" in a.parent ? a.parent.id : refIds.get(a.parent.ref);
      if (!parentId) continue;
      safely("add", () => {
        const id = addChild(doc, parentId, a.text);
        refIds.set(a.ref, id);
        const m = nodes.get(id)!;
        if (a.note) updateNode(doc, id, { note: a.note });
        m.set(SPAN_KEY, a.span);
        if (a.flag) {
          m.set(FLAG_KEY, { reason: a.flag });
          result.flagged++;
        }
        result.added++;
      });
    }
    for (const r of rewrites) {
      if (
        safely("rewrite", () => {
          for (const [k, v] of Object.entries(r.patch)) r.m.set(k, v);
          if (r.span) r.m.set(SPAN_KEY, r.span);
        })
      )
        result.rewritten++;
    }
    for (const f of flags) {
      const m = "m" in f.target ? f.target.m : nodes.get(refIds.get(f.target.ref) ?? "");
      if (!(m instanceof Y.Map)) continue;
      if (
        safely("flag", () => {
          if (f.reason === null) m.delete(FLAG_KEY);
          else m.set(FLAG_KEY, { reason: f.reason });
        })
      )
        result.flagged++;
    }
    for (const id of removes) {
      if (
        safely("remove", () => {
          for (const d of subtree(id)) nodes.delete(d);
        })
      )
        result.removed++;
    }
  });
  return result;
}
