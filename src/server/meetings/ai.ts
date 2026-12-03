import { createHash } from "node:crypto";
import { and, asc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import * as Y from "yjs";
import { z } from "zod";
import type { DB } from "@/server/db/client";
import { meeting, meetingReport, meetingSegment } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import type { CollabHandle } from "@/server/runtime";
import type { KeyedQueue } from "@/server/mcp/tools";
import type { AiClient } from "@/server/ai/client";
import { EFFORT, MEETING_FINAL_NO_MAP_SYSTEM, MEETING_INTERIM_REPORT_SYSTEM, SYSTEM_PROMPTS } from "@/server/ai/branch";
import { MAX_OUTLINE_CHARS, modelFor, runAiCall } from "@/server/ai/service";
import { currentState } from "@/server/services/versions";
import { getTree, type TreeNode } from "@/lib/mindmap/doc";
import { notifyMeetingReport } from "@/server/mail/notify";
import { publish } from "./events";
import { ensureMeetingMap, meetingMapRow } from "./map";
import { isAiOwned, MapDeltaSchema, type MapDelta } from "./map-delta";
import { renameSpeakersInMap, writeMeetingMap } from "./map-writer";
import { INTERIM_MATERIAL_CHARS, materialsForPrompt, materialsHash, materialsMatch } from "./materials";
import { MAX_FINAL_REPORTS, meetingSettings, REPORT_FAILED_MESSAGE, REPORT_LIMIT_MESSAGE, type Meeting } from "./service";
import { attendeeNames, mmss, renameSpeakersInReport, speakerLabel } from "./speakers";
import type { DeltaResult, MeetingReport, ReviewItem, ScheduleCandidate, TermChange, TermReviewItem } from "./types";
import { countTerm, mergeReviewItems, mergeTermItems, replaceTerm, termsInNewReport } from "./review-merge";
import { cleanScheduleCandidates, mergeScheduleCandidates, meetingDayOf } from "./schedule-review";
import { claimCompletion, markCompletionRan, runMapCompletion } from "./map-complete";

/**
 * Meeting AI: the interim report + live meeting map refresh (one call), and the final report + transcript review +
 * final map delta. server.ts module graph only (carry-in d): reached from the audio socket's interim timer and the
 * job queue's onTranscribed, never from a Next route (tests/unit/meeting-map-graph.test.ts).
 *
 * Billing: every call is charged (quota, ai_call_log) to the meeting creator; the map is written as `meeting-ai`.
 * Quota is counted per model call (a long final pass with 3 parts + the merge counts 4).
 */
export type MeetingAiDeps = {
  db: DB;
  api: AiClient | null;
  cli: AiClient | null;
  collab: CollabHandle | null;
  mapWrites: KeyedQueue;
  now?: () => Date;
};

/** Status note when an interim report was skipped for quota or credit ("AI 사용량이 모두 소진되었습니다"). */
export const AI_SPENT_NOTE = "AI 사용량이 모두 소진되었습니다";
/**
 * Final report attempts per meeting (AI cost bound, carry 7b; `meeting_report.final_runs`). Every attempt that
 * reaches the model counts, failed ones included (fix I-1), so a final that keeps failing (boot requeue, late chunks)
 * stops too. Past the bound the transcript is still replaced, the report and map stay, and the meeting ends `done`
 * with REPORT_LIMIT_MESSAGE.
 * Cost bounds per meeting, all through runAiCall and billed to the creator (no dollar figure: it depends on length):
 * - at most 5 attempts, shared by re-STT runs, 「자료로 다시 정리」 and 다시 시도; an attempt that reached no model is
 *   given back;
 * - one attempt = one meeting_final call per part (a transcript over 40,000 prompt characters is split into 20-minute
 *   windows, which have no character cap), each with up to 20,000 characters of materials and, on the first pass, the
 *   outline; one merge call when there are several parts; and one meeting_complete call (outline, a transcript under
 *   30,000 characters, 20,000 of materials, 16,000 output tokens);
 * - at most 20 meeting_terms calls (30,000 input characters each);
 * - interim calls every `interimMinutes` while recording (up to 20,000 transcript and 8,000 material characters).
 * A reorganize runs outside the single-job queue, so several meetings may call models at once; only the creator's
 * quota bounds that.
 */
export { MAX_FINAL_REPORTS };
/**
 * Per-call SDK options of the final and merge calls (I-2). Non-streaming: the client's injectable SDK slice has
 * only `parse`/`create`, and the zod structured-output helpers are used through `parse`. A part can be long, so
 * the timeout is longer than the client's 120 s default and a timed-out call is retried once, not twice.
 * The pre-flag real-API smoke tunes these.
 */
export const FINAL_TIMEOUT_MS = 300_000;
export const FINAL_MAX_RETRIES = 1;
export const FINAL_MAX_TOKENS = 16_000;
const AI_LINE = /\] \(ai\) /;
/** A final transcript longer than this (prompt lines) is reported in 20-minute parts, then merged. */
export const FINAL_PART_CHARS = 40_000;
export const FINAL_PART_MS = 20 * 60_000;
/** New live transcript span an interim needs (0 with STT_FAKE=1). */
export const MIN_INTERIM_SPAN_MS = 30_000;
/** Lines sent to one interim; the rest waits for the next tick (interimThroughMs moves to the last line sent). */
const MAX_INTERIM_LINES = 300;
const MAX_INTERIM_CHARS = 20_000;
const MAX_REVIEW_ITEMS = 100;
const MAX_SCHEDULES = 30;
const MAX_TERMS = 30;
const MAX_TERM_CHARS = 100;
/** A one-character `from` would change far too much (every 대, every A). */
const MIN_TERM_CHARS = 2;
/** Materials in the final (1단계) prompt: at most this many characters. */
export const FINAL_MATERIAL_CHARS = 20_000;
const MAX_REASON = 200;
const EMPTY_REPORT: MeetingReport = { summary: [], decisions: [], todos: [] };

// ── wire schemas (structured outputs: no tuples, no numeric/string/array constraints) ──────────────────

const WireLines = z.object({ from: z.number(), to: z.number() });
const WireDelta = z.object({
  add: z.array(
    z.object({
      ref: z.string(),
      parent: z.string(),
      text: z.string(),
      note: z.string().optional(),
      lines: WireLines,
      flag: z.string().optional(),
    }),
  ),
  rewrite: z.array(
    z.object({ id: z.string(), seen: z.string(), text: z.string().optional(), note: z.string().optional(), lines: WireLines.optional() }),
  ),
  remove: z.array(z.object({ id: z.string(), seen: z.string() })),
  flags: z.array(z.object({ id: z.string(), reason: z.string().nullable() })),
});
const WireReport = z.object({
  summary: z.array(z.string()),
  decisions: z.array(z.string()),
  todos: z.array(z.object({ task: z.string(), owner: z.string().optional(), due: z.string().optional() })),
});
const WireReview = z.array(
  z.object({
    kind: z.enum(["flag", "fix"]),
    line: z.number(),
    original: z.string(),
    suggestion: z.string().optional(),
    reason: z.string(),
  }),
);
export const InterimSchema = z.object({ report: WireReport, delta: WireDelta });
/** Manual map mode: the interim answers the report only. */
export const InterimReportSchema = z.object({ report: WireReport });
/** Optional with a default (an answer without it is fine): the dated schedules of 일정 검토. */
const WireSchedules = z
  .array(
    z.object({
      title: z.string(),
      startDate: z.string(),
      endDate: z.string().optional(),
      timeText: z.string().optional(),
      assignee: z.string().optional(),
      line: z.number(),
    }),
  )
  .default([]);
/** Optional with a default (R-b): the 🟣 term review, misheard or miswritten terms across the whole transcript. */
const WireTerms = z.array(z.object({ from: z.string(), to: z.string(), reason: z.string() })).default([]);
export const FinalSchema = z.object({ report: WireReport, review: WireReview, delta: WireDelta, schedules: WireSchedules, terms: WireTerms });
/** Manual map mode: the final answers report, review and schedules, no map delta. */
export const FinalNoMapSchema = FinalSchema.omit({ delta: true });
export const MergeSchema = z.object({ report: WireReport });
type WireDeltaT = z.infer<typeof WireDelta>;

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────────

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const cut = (s: string, n: number) => oneLine(s).slice(0, n).trim();

export { mmss };

function cleanReport(r: z.infer<typeof WireReport>): MeetingReport {
  const list = (xs: string[], max: number) => xs.map((x) => cut(x, 300)).filter(Boolean).slice(0, max);
  return {
    summary: list(r.summary, 20),
    decisions: list(r.decisions, 30),
    todos: r.todos
      .map((t) => {
        const task = cut(t.task, 300);
        const owner = t.owner ? cut(t.owner, 60) : "";
        const due = t.due ? cut(t.due, 60) : "";
        return { task, ...(owner ? { owner } : {}), ...(due ? { due } : {}) };
      })
      .filter((t) => t.task)
      .slice(0, 50),
  };
}

function toDelta(w: WireDeltaT): MapDelta {
  return MapDeltaSchema.parse({
    add: w.add.map((a) => ({ ...a, lines: [a.lines.from, a.lines.to] })),
    rewrite: w.rewrite.map((r) => ({ ...r, lines: r.lines ? [r.lines.from, r.lines.to] : undefined })),
    remove: w.remove,
    flags: w.flags,
  });
}

const deltaEmpty = (d: MapDelta) => !d.add.length && !d.rewrite.length && !d.remove.length && !d.flags.length;

/**
 * The map as the AI sees it: `[<id>] (ai|사람) text`, indented two spaces per depth. `ai` only for AI-owned nodes
 * (isAiOwned); every other node, the root included, is `(사람)` (protected).
 */
export function meetingOutline(doc: Y.Doc): string {
  const nodes = doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;
  let tree: TreeNode;
  try {
    tree = getTree(doc);
  } catch {
    return "";
  }
  const out: string[] = [];
  const walk = (n: TreeNode, depth: number) => {
    const m = nodes.get(n.id);
    out.push(`${"  ".repeat(depth)}[${n.id}] (${m && isAiOwned(m) ? "ai" : "사람"}) ${oneLine(n.text)}`);
    for (const c of n.children) walk(c, depth + 1);
  };
  walk(tree, 0);
  return out.join("\n");
}

/** The meeting map's outline, or null when there is no live map (none, trashed, moved to another project, empty or too large). */
async function loadOutline(deps: MeetingAiDeps, meetingId: string): Promise<string | null> {
  const row = await meetingMapRow(deps.db, meetingId);
  if (!row || row.deletedAt || row.otherProject) return null;
  const state = await currentState(deps.db, deps.collab, row.id);
  if (!state) return null;
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const outline = meetingOutline(doc);
  doc.destroy();
  if (!outline) return null;
  if (outline.length > MAX_OUTLINE_CHARS) {
    console.warn(`[meetings] ${meetingId} meeting map too large for the AI: no map changes this time`);
    return null;
  }
  return outline;
}

/** `outline: undefined` = the report-only (manual map mode) prompt: no `<map>`, no delta talk. null = a map-mode call without a usable map. */
function buildPrompt(p: { lines: string[]; report: MeetingReport | null; outline: string | null | undefined; materials?: string | null; extra?: string[] }): string {
  return [
    `<transcript>\n${p.lines.join("\n")}\n</transcript>`,
    `<report>\n${JSON.stringify(p.report ?? EMPTY_REPORT)}\n</report>`,
    ...(p.outline === undefined ? [] : [`<map>\n${p.outline ?? "(no map)"}\n</map>`]),
    ...(p.outline === null ? ["There is no meeting map: return an empty delta."] : []),
    ...(p.materials ? [`<materials>\n${p.materials}\n</materials>`] : []),
    ...(p.extra ?? []),
  ].join("\n\n");
}

/** The meeting-date line of a final prompt: relative dates (다음 주 화요일) are resolved against it. */
export function meetingDateLine(meetingDay: string): string {
  const weekday = "일월화수목금토"[new Date(`${meetingDay}T00:00:00Z`).getUTCDay()];
  return `Meeting date: ${meetingDay} (${weekday}, Asia/Seoul). Resolve relative dates against it.`;
}

/**
 * One part's 1단계 (meeting_final) prompt. `outline` undefined = the report-only prompt (manual map mode, or any re-run:
 * no `<map>`, no delta); a string or null = the map prompt. `hints` go before the meeting date. Also used by
 * scripts/meeting-real-check.ts (R11), so the real-model check sends what the server sends.
 */
export function finalPartPrompt(p: {
  lines: string[];
  report: MeetingReport | null;
  outline: string | null | undefined;
  materials: string | null;
  meetingDay: string;
  hints?: string[];
}): string {
  return buildPrompt({
    lines: p.lines,
    report: p.report,
    outline: p.outline,
    materials: p.materials,
    extra: [
      ...(p.hints ?? []),
      meetingDateLine(p.meetingDay),
      p.outline === undefined
        ? "The meeting is over: return the final report, the transcript review, the terms and the schedules."
        : "The meeting is over: return the final report, the transcript review, the terms, the schedules and the map delta.",
    ],
  });
}

const isRecording = (m: Pick<Meeting, "status" | "endedAt" | "deletedAt"> | undefined) =>
  !!m && !m.deletedAt && m.status === "recording" && !m.endedAt;

async function reportRow(db: DB, meetingId: string) {
  const [r] = await db.select().from(meetingReport).where(eq(meetingReport.meetingId, meetingId)).limit(1);
  return r ?? null;
}

/**
 * Whether a final pass writes the meeting map (a 1단계 delta): only the first final pass of an auto meeting (R2). Once
 * a final report exists or the map completion ran, a re-run (re-STT, boot requeue, late audio, 「자료로 다시 정리」)
 * never applies one. A manual meeting never has its map written by a delta: the final answers report, review and
 * schedules only.
 */
export function finalAppliesMap(
  m: Pick<Meeting, "mapMode">,
  rep: Pick<NonNullable<Awaited<ReturnType<typeof reportRow>>>, "final" | "completionRanAt"> | null | undefined,
): boolean {
  return m.mapMode === "auto" && !rep?.final && !rep?.completionRanAt;
}

const minSpanMs = () => (process.env.STT_FAKE === "1" ? 0 : MIN_INTERIM_SPAN_MS);

// ── interim ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * One interim report + live map refresh (one `meeting_interim` call). null (no AI call, no write) when the
 * meeting is not recording, nothing new arrived since `interimThroughMs`, the new span is under 30 s (0 with
 * STT_FAKE=1), the creator is gone, or quota/credit is spent (then a status note is published and the lines wait).
 * After the call the report is saved and published even if the meeting stopped meanwhile; the map delta is applied
 * only while it is still recording.
 */
export async function generateInterimReport(
  deps: MeetingAiDeps,
  meetingId: string,
): Promise<{ report: MeetingReport; map: DeltaResult | null } | null> {
  const { db } = deps;
  const [m] = await db.select().from(meeting).where(eq(meeting.id, meetingId)).limit(1);
  if (!isRecording(m)) return null;
  const rep = await reportRow(db, meetingId);
  const through = rep?.interimThroughMs ?? 0;
  const fresh = await db
    .select()
    .from(meetingSegment)
    .where(and(eq(meetingSegment.meetingId, meetingId), eq(meetingSegment.kind, "live"), gt(meetingSegment.endMs, through)))
    .orderBy(asc(meetingSegment.startMs), asc(meetingSegment.seq));
  if (!fresh.length) return null;
  const sent: typeof fresh = [];
  let chars = 0;
  for (const g of fresh) {
    if (sent.length >= MAX_INTERIM_LINES || (sent.length && chars + g.text.length > MAX_INTERIM_CHARS)) break;
    sent.push(g);
    chars += g.text.length;
  }
  const last = sent[sent.length - 1];
  if (last.endMs - sent[0].startMs < minSpanMs()) return null;
  if (!m.createdBy) {
    console.warn(`[meetings] ${meetingId} interim skipped: the meeting has no creator to bill`);
    return null;
  }
  const manual = m.mapMode === "manual";
  // manual map mode: the AI never reads or writes the map; the call is the report alone
  const outline = manual ? null : await loadOutline(deps, meetingId);
  const prompt = buildPrompt({
    lines: sent.map((g, i) => `${i + 1}. [${mmss(g.startMs)}] ${oneLine(g.text)}`),
    report: rep?.interim ?? null,
    outline: manual ? undefined : outline,
    materials: await materialsForPrompt(db, meetingId, INTERIM_MATERIAL_CHARS),
    extra: [manual ? "Return the updated report for these new lines." : "Return the updated report and a small map delta for these new lines."],
  });
  const model = await modelFor(db, "meeting_interim");
  let out: { report: z.infer<typeof WireReport>; delta?: WireDeltaT };
  try {
    out = await runAiCall(deps, m.createdBy, "meeting_interim", (ai) =>
      manual
        ? ai.generate({
            feature: "meeting_interim",
            model,
            effort: EFFORT.meeting_interim,
            system: MEETING_INTERIM_REPORT_SYSTEM,
            prompt,
            schema: InterimReportSchema,
            maxTokens: 4000,
          })
        : ai.generate({
            feature: "meeting_interim",
            model,
            effort: EFFORT.meeting_interim,
            system: SYSTEM_PROMPTS.meeting_interim,
            prompt,
            schema: InterimSchema,
            maxTokens: 8000,
          }),
    );
  } catch (e) {
    if (e instanceof AppError && (e.code === "AI_EXHAUSTED" || e.code === "AI_LIMIT" || e.code === "FEATURE_OFF")) {
      // recording goes on; the lines are not consumed, so the next tick covers them once AI is back (or the creator's
      // `meeting` bundle is switched on again)
      const note = e.code === "FEATURE_OFF" ? e.message : AI_SPENT_NOTE;
      publish(meetingId, {
        type: "status", status: m.status, progress: m.progress, sttLive: m.sttLiveAvailable, mapId: m.mapId, note,
      });
      return null;
    }
    throw e;
  }

  const report = cleanReport(out.report);
  const throughMs = Math.max(through, last.endMs);
  await db
    .insert(meetingReport)
    .values({ meetingId, interim: report, interimThroughMs: throughMs })
    .onConflictDoUpdate({ target: meetingReport.meetingId, set: { interim: report, interimThroughMs: throughMs } });
  publish(meetingId, { type: "interim", report });

  const [now] = await db
    .select({ status: meeting.status, endedAt: meeting.endedAt, deletedAt: meeting.deletedAt, mapMode: meeting.mapMode })
    .from(meeting)
    .where(eq(meeting.id, meetingId))
    .limit(1);
  if (!isRecording(now)) return { report, map: null }; // finished while the call ran: the delta is dropped
  if (manual || now.mapMode !== "auto" || !out.delta) return { report, map: null }; // switched to manual while the call ran: dropped
  const delta = toDelta(out.delta);
  if (!outline || deltaEmpty(delta)) return { report, map: null };
  const map = await writeMeetingMap(deps, meetingId, delta, {
    lineSpans: sent.map((g) => ({ startMs: g.startMs, endMs: g.endMs })),
    mode: "live",
  });
  return { report, map };
}

// ── final ────────────────────────────────────────────────────────────────────────────────────────────

type Seg = typeof meetingSegment.$inferSelect;

/** Identity of a final transcript as STT wrote it (texts, times, speakers; not the names). */
function transcriptHash(segs: Seg[]): string {
  return createHash("sha256")
    .update(JSON.stringify(segs.map((g) => [g.seq, g.startMs, g.endMs, g.speaker, g.text])))
    .digest("hex");
}
/** The stored hash of a final pass over no segments (an empty report). */
const EMPTY_TRANSCRIPT_HASH = transcriptHash([]);

/** Final transcript parts: one, or 20-minute windows when the prompt lines would pass FINAL_PART_CHARS. */
function splitParts(segs: Seg[], lineOf: (g: Seg, i: number) => string): Seg[][] {
  const total = segs.reduce((n, g, i) => n + lineOf(g, i).length + 1, 0);
  if (total <= FINAL_PART_CHARS) return [segs];
  const t0 = segs[0].startMs;
  const parts = new Map<number, Seg[]>();
  for (const g of segs) {
    const k = Math.floor(Math.max(0, g.startMs - t0) / FINAL_PART_MS);
    const list = parts.get(k);
    if (list) list.push(g);
    else parts.set(k, [g]);
  }
  return [...parts.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
}

/** Review items of one part: `line` names a line of that part; `original` must be in its segment, else dropped. */
function reviewItems(w: z.infer<typeof WireReview>, part: Seg[]): ReviewItem[] {
  const out: ReviewItem[] = [];
  for (const r of w) {
    if (!Number.isInteger(r.line) || r.line < 1 || r.line > part.length) continue;
    const seg = part[r.line - 1];
    const original = r.original.trim();
    if (!original || !seg.text.includes(original)) continue;
    const suggestion = r.suggestion?.trim() ?? "";
    if (r.kind === "fix" && (!suggestion || suggestion === original)) continue;
    out.push({
      id: crypto.randomUUID(),
      kind: r.kind,
      segmentId: seg.id,
      seq: seg.seq,
      original,
      ...(r.kind === "fix" ? { suggestion: suggestion.slice(0, 2000) } : {}),
      reason: cut(r.reason, MAX_REASON),
      state: "open",
    });
  }
  return out;
}

/**
 * Term items of one part: `from` (at least MIN_TERM_CHARS) must have a place to change in some segment of the part
 * (countTerm: not only inside an existing `to`, whole words for Latin terms), differ from `to`, and both are at most
 * MAX_TERM_CHARS. `seen` (the `from`s already taken, across parts) drops duplicates.
 */
export function termItems(w: z.infer<typeof WireTerms>, part: Pick<Seg, "text">[], seen: Set<string>): TermReviewItem[] {
  const out: TermReviewItem[] = [];
  for (const t of w) {
    const from = t.from.trim();
    const to = t.to.trim();
    if (from.length < MIN_TERM_CHARS || !to || from === to || from.length > MAX_TERM_CHARS || to.length > MAX_TERM_CHARS || seen.has(from)) continue;
    if (!part.some((g) => countTerm(g.text, from, to) > 0)) continue;
    seen.add(from);
    out.push({ id: crypto.randomUUID(), from, to, reason: cut(t.reason, MAX_REASON), state: "open" });
  }
  return out;
}

/**
 * Accepted terms again over new segment texts (R1): every segment where `from` is still found gets the term, and
 * `applied.segments` is rebuilt from those texts. A segment where nothing was replaced keeps its old record while that
 * record's `after` is still the segment's text (a run over text the term was already applied to keeps its revert data).
 * Report and node changes are untouched. `texts` (segment id → text) is updated in place.
 */
function carryTerms(terms: TermReviewItem[], segs: Seg[], texts: Map<string, string>): TermReviewItem[] {
  return terms.map((t) => {
    if (t.state !== "accepted") return t;
    const old = new Map((t.applied?.segments ?? []).map((c) => [c.key, c]));
    const segments: TermChange[] = [];
    for (const g of segs) {
      const key = String(g.seq);
      const text = texts.get(g.id) ?? g.text;
      if (countTerm(text, t.from, t.to) > 0) {
        const after = replaceTerm(text, t.from, t.to);
        texts.set(g.id, after);
        segments.push({ key, before: text, after });
      } else {
        const prev = old.get(key);
        if (prev && prev.after === text) segments.push(prev);
      }
    }
    return { ...t, applied: { segments, report: t.applied?.report ?? [], nodes: t.applied?.nodes ?? [] } };
  });
}

/**
 * Keeps the review of a report that is not regenerated (same transcript, or the cost bound) valid after the final
 * segments were replaced: each item follows its seq to the new segment id; an accepted fix is applied again to the
 * new (raw) text (any kind: a fix, or a 🔴 or 🔵 the user edited by hand); an item whose words are no longer in its
 * segment is dropped.
 * generateFinalReport calls it on every run that follows an STT (it cannot tell a re-STT whose text came out the same
 * from no re-STT at all). Over text the edits are already in it changes nothing: a suggestion already present (also as
 * a later 🟣 term changed it) is not applied again (대시 → 대시보드 over 대시보드), and a term applies only where `from`
 * is still found. Task 7's 「자료로 다시 정리」 runs on the stored segments with no STT and does not call it (R-a).
 * Then each accepted 🟣 term is applied again (carryTerms), after the review items (R1). The review, the terms and the
 * segments are read and written under the report row lock, so an accept landing meanwhile is neither lost nor doubled.
 */
export async function carryReview(db: DB, meetingId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [rep] = await tx.select().from(meetingReport).where(eq(meetingReport.meetingId, meetingId)).limit(1).for("update");
    if (!rep || (!rep.review.length && !rep.termReview.some((t) => t.state === "accepted"))) return;
    const segs = await finalSegments(tx as unknown as DB, meetingId);
    const texts = new Map<string, string>();
    const kept = carryItems(rep.review, rep.termReview, segs, texts);
    const terms = carryTerms(rep.termReview, segs, texts);
    for (const [id, text] of texts) await tx.update(meetingSegment).set({ text }).where(eq(meetingSegment.id, id));
    await tx.update(meetingReport).set({ review: kept, termReview: terms }).where(eq(meetingReport.meetingId, meetingId));
  });
}

/**
 * The review items over new segments (see carryReview); `texts` (segment id → text) receives the re-applied fixes. An
 * accepted fix whose words a later accepted 🟣 term changed is kept as it is.
 */
function carryItems(review: ReviewItem[], terms: TermReviewItem[], segs: Seg[], texts: Map<string, string>): ReviewItem[] {
  const bySeq = new Map(segs.map((g) => [g.seq, g]));
  const accepted = terms.filter((t) => t.state === "accepted");
  // a suggestion as accepted 🟣 terms later changed it (대쉬보드 → 대시보드 inside an accepted 🔵's words)
  const termed = (words: string) => accepted.reduce((w, t) => replaceTerm(w, t.from, t.to), words);
  const kept: ReviewItem[] = [];
  for (const item of review) {
    const seg = typeof item.seq === "number" ? bySeq.get(item.seq) : undefined;
    if (!seg) continue;
    const text = texts.get(seg.id) ?? seg.text;
    if (item.state === "accepted" && item.suggestion) {
      const suggestion = item.suggestion;
      // already holding the suggestion (대시 → 대시보드 over 대시보드): never replace again
      if (text.includes(suggestion) || text.includes(termed(suggestion))) {
        /* applied already (a later 🟣 term may have changed its words: it stays accepted) */
      } else if (text.includes(item.original)) texts.set(seg.id, text.replace(item.original, () => suggestion));
      else continue;
    } else if (!text.includes(item.original)) continue;
    kept.push({ ...item, segmentId: seg.id });
  }
  return kept;
}

const finalSegments = (db: DB, meetingId: string) =>
  db
    .select()
    .from(meetingSegment)
    .where(and(eq(meetingSegment.meetingId, meetingId), eq(meetingSegment.kind, "final")))
    .orderBy(asc(meetingSegment.seq));

/**
 * The final report (queue onTranscribed; also every 「받아쓰기 요청」 re-run). Order:
 * 1. The first final pass (no final report yet) creates the meeting map when it has none: an upload meeting gets
 *    its map here. A re-run never recreates a map the user deleted.
 * 2. Same transcript as the last report (hash) and the same materials (materialsHash; none stored = no materials, R-d)
 *    → no AI call. The attempt is counted before the first model call;
 *    past MAX_FINAL_REPORTS → no AI call, `{ note: REPORT_LIMIT_MESSAGE }`. The review follows the new segment ids
 *    (carryReview) exactly once per call: in the hash-equal path, or early on a re-run, so a skipped or failed run
 *    has moved it too. The stored hash stays the raw transcript's, computed before the carry.
 * 3. One `meeting_final` call ({report, review, terms, schedules, delta}; materials in the prompt) per part; each
 *    part's delta is applied (mode final, same protection rule) before the next part, which re-reads the outline.
 *    Several parts end with a merge call.
 * 4. The report is replaced; the review and the terms keep the decided items and take the fresh ones
 *    (mergeReviewItems, mergeTermItems). The materials hash read at the start is saved with it.
 * 5. The first final pass only (no final report at the start): claimCompletion, and when that wins, the map completion
 *    (맵 완성, runMapCompletion, which never throws: its failure is the banner's, the report stays). A re-run never
 *    claims it (R2), also on meetings finalized before it existed.
 * An AI failure throws (the queue sets `done` + REPORT_FAILED_MESSAGE): with one part the map is untouched; with
 * several, the deltas of the parts already done stay (each was a complete, validated write).
 */
export async function generateFinalReport(deps: MeetingAiDeps, meetingId: string): Promise<void | { note: string }> {
  const { db } = deps;
  const [m] = await db.select().from(meeting).where(eq(meeting.id, meetingId)).limit(1);
  if (!m || m.deletedAt) return;
  const rep = await reportRow(db, meetingId);
  if (!rep?.final) await ensureMeetingMap(db, meetingId);
  let segs = await finalSegments(db, meetingId);
  const hash = transcriptHash(segs);
  // read before the prompt's materials: a material added meanwhile leaves the report marked as made without it
  const { same: sameMaterials, hash: mHash } = await materialsMatch(db, meetingId, rep?.materialsHash ?? null);
  if (rep?.final && rep.finalHash === hash && sameMaterials) return void (await carryReview(db, meetingId));
  if (!segs.length) {
    await saveFinal(db, meetingId, EMPTY_REPORT, [], hash, undefined, { materialsHash: mHash });
    return;
  }
  // a re-STT may have replaced the segments (raw text; the same text as before when only the materials changed): the
  // review follows them now, once, before any bound or failure path (a no-op over segments that kept their edits)
  if (rep) {
    await carryReview(db, meetingId);
    segs = await finalSegments(db, meetingId);
  }
  if (!m.createdBy) throw new AppError("AI_UNAVAILABLE", "회의를 만든 사람이 없어 보고서를 만들 수 없어요");
  // I-1: the attempt is counted before the first model call, so a final that keeps failing (boot requeue of
  // `reporting`, boot re-assembly, late chunks) still reaches the bound
  if (!(await countAttempt(db, meetingId))) {
    console.warn(`[meetings] ${meetingId} final report not regenerated: ${MAX_FINAL_REPORTS} attempts already made`);
    return { note: REPORT_LIMIT_MESSAGE };
  }
  // Fable S6: a final over no segments stored an empty report; it was not the first final pass (R2), so the first one
  // over a real transcript still gets the 1단계 delta and claims the completion
  const first = !rep?.final || (rep.finalHash === EMPTY_TRANSCRIPT_HASH && !rep.completionRanAt);
  const progress = { answered: 0 };
  let claimed = false;
  try {
    ({ claimed } = await runFinal(deps, m, first && rep ? { ...rep, final: null } : rep, segs, { hash, materials: mHash }, progress, { claim: first }));
  } catch (e) {
    // Carry item (Task 10): an attempt that never reached a model costs nothing, so it does not use up the bound
    if (!progress.answered && isUnbilled(e)) await giveBackAttempt(db, meetingId).catch((e2) => console.error(`[meetings] ${meetingId} give back`, e2));
    throw e;
  }
  // R2: the map completion runs once, after the first final pass (its 1단계 delta is already applied), claimed in the
  // pass's save transaction (final review Minor 2: a crash in between cannot lose it); the pass above was billed, so
  // the attempt stands whatever the completion does
  if (claimed) await runMapCompletion(deps, meetingId);
}

/**
 * 「자료로 다시 정리」 (scope `all`) and 「맵 정리 실패 · 다시 시도」 (scope `map`), started by requestReorganize (the
 * meeting is `reporting`). One attempt against MAX_FINAL_REPORTS (past it: `done` with REPORT_LIMIT_MESSAGE, no call).
 * `all`: 1단계 again on the stored final segments, human edits included (no STT, no carryReview: R-a), never with a map
 * delta (R-f), the stored transcript hash kept and the current materials hash saved; then the map completion. `map`: the
 * map completion only. `completion_ran_at` is marked just before the completion runs, so a failed 1단계 or a limit
 * leaves it as it was (final review Minor 4), and never on a meeting whose stored final has no segments (Minor 3: its
 * first real transcript still gets the first pass). Billing goes to the creator. Always ends with the conditional
 * `reporting → done` (published) that also ends the `running` marker requestReorganize set (the new outcome, else the
 * state before it); a 1단계 failure ends `done` with REPORT_FAILED_MESSAGE and the stored report stays. A run that
 * reached no model at all (the completion skipped or unbilled, and no billed 1단계 call) gives its attempt back
 * (review I-1, Fable S8). A server restart meanwhile ends `done` with the completion `failed` (queue resetStuck, S2).
 */
export async function reorganizeMeeting(deps: MeetingAiDeps, meetingId: string, scope: "all" | "map"): Promise<void> {
  const { db } = deps;
  let error: string | null = null;
  try {
    const [m] = await db.select().from(meeting).where(eq(meeting.id, meetingId)).limit(1);
    if (!m || m.deletedAt) return;
    if (!m.createdBy) throw new AppError("AI_UNAVAILABLE", "회의를 만든 사람이 없어 다시 정리할 수 없어요");
    if (!(await countAttempt(db, meetingId))) {
      console.warn(`[meetings] ${meetingId} not reorganized: ${MAX_FINAL_REPORTS} attempts already made`);
      error = REPORT_LIMIT_MESSAGE;
      return;
    }
    let billed = false;
    const segs = await finalSegments(db, meetingId);
    if (scope === "all") {
      const rep = await reportRow(db, meetingId);
      const mHash = await materialsHash(db, meetingId);
      if (segs.length) {
        const progress = { answered: 0 };
        try {
          await runFinal(deps, m, rep, segs, { hash: null, materials: mHash }, progress, { noMap: true });
          billed = true;
        } catch (e) {
          if (!progress.answered && isUnbilled(e)) await giveBackAttempt(db, meetingId).catch((e2) => console.error(`[meetings] ${meetingId} give back`, e2));
          throw e;
        }
      } else {
        await db.update(meetingReport).set({ materialsHash: mHash }).where(eq(meetingReport.meetingId, meetingId));
      }
    }
    if (segs.length) await markCompletionRan(db, meetingId);
    const reached = { model: false };
    await runMapCompletion(deps, meetingId, { reached });
    if (!billed && !reached.model) await giveBackAttempt(db, meetingId).catch((e2) => console.error(`[meetings] ${meetingId} give back`, e2));
  } catch (e) {
    console.error(`[meetings] ${meetingId} reorganize (${scope}) failed`, e);
    error = e instanceof AppError && e.code === "FEATURE_OFF" ? e.message : REPORT_FAILED_MESSAGE;
  } finally {
    await endReorganize(db, meetingId, error).catch((e) => console.error(`[meetings] ${meetingId} reorganize status not ended`, e));
  }
}

/**
 * In one transaction: the `running` completion marker becomes its `result`, else the state before it (`prev`), and
 * `reporting → done` (conditional: only while still reporting and not deleted), published like the queue's.
 */
async function endReorganize(db: DB, meetingId: string, error: string | null): Promise<void> {
  const r = await db.transaction(async (tx) => {
    await tx
      .update(meetingReport)
      .set({ completion: sql`coalesce(${meetingReport.completion}->'result', nullif(${meetingReport.completion}->'prev', 'null'::jsonb))` })
      .where(and(eq(meetingReport.meetingId, meetingId), sql`${meetingReport.completion}->>'state' = 'running'`));
    return tx
      .update(meeting)
      .set({ status: "done", progress: 100, error })
      .where(and(eq(meeting.id, meetingId), eq(meeting.status, "reporting"), isNull(meeting.deletedAt)))
      .returning({ mapId: meeting.mapId, sttLive: meeting.sttLiveAvailable });
  });
  if (!r.length) return;
  publish(meetingId, { type: "status", status: "done", progress: 100, sttLive: r[0].sttLive, mapId: r[0].mapId, ...(error ? { error } : {}) });
}

/**
 * Errors runAiCall throws before any model is reached (the creator's `meeting` bundle off, quota used up, credit gone —
 * also when the API itself answers that the credit is gone, which bills nothing — or no AI configured). AI_FAILED is never one: the model may have
 * been reached. A process restart in the middle of a final is deliberately NOT given back: it cannot be told apart
 * from a run whose calls were billed, and boot requeues of `reporting` are exactly the loop the bound stops (I-1).
 */
const isUnbilled = (e: unknown) =>
  e instanceof AppError &&
  (e.code === "AI_LIMIT" || e.code === "AI_EXHAUSTED" || e.code === "AI_UNAVAILABLE" || e.code === "FEATURE_OFF");

async function giveBackAttempt(db: DB, meetingId: string): Promise<void> {
  await db
    .update(meetingReport)
    .set({ finalRuns: sql`${meetingReport.finalRuns} - 1` })
    .where(and(eq(meetingReport.meetingId, meetingId), gt(meetingReport.finalRuns, 0)));
}

/** One attempt against MAX_FINAL_REPORTS (conditional, so concurrent or repeated runs never pass the bound). */
async function countAttempt(db: DB, meetingId: string): Promise<boolean> {
  await db.insert(meetingReport).values({ meetingId }).onConflictDoNothing();
  const r = await db
    .update(meetingReport)
    .set({ finalRuns: sql`${meetingReport.finalRuns} + 1` })
    .where(and(eq(meetingReport.meetingId, meetingId), lt(meetingReport.finalRuns, MAX_FINAL_REPORTS)))
    .returning({ runs: meetingReport.finalRuns });
  return r.length > 0;
}

async function runFinal(
  deps: MeetingAiDeps,
  m: Meeting,
  rep: Awaited<ReturnType<typeof reportRow>>,
  segs: Seg[],
  hashes: { hash: string | null; materials: string },
  progress: { answered: number },
  o: { noMap?: boolean; claim?: boolean } = {},
): Promise<{ claimed: boolean }> {
  const { db } = deps;
  const meetingId = m.id;
  const billTo = m.createdBy!;
  const nameOf = await attendeeNames(db, meetingId);
  const lineOf = (g: Seg, i: number) => {
    const who = speakerLabel(g.speaker, m.speakerMap, nameOf);
    return `${i + 1}. [${mmss(g.startMs)}${who ? ` ${who}` : ""}] ${oneLine(g.text)}`;
  };
  const parts = splitParts(segs, lineOf);
  const model = await modelFor(db, "meeting_final");
  const withMap = !o.noMap && finalAppliesMap(m, rep);
  // the map already has meeting-ai branches (live refresh or an earlier final pass): update, don't append
  const rerunHint = (outline: string | null) =>
    rep?.final || (outline && AI_LINE.test(outline))
      ? ["The map already holds (ai) branches from an earlier pass (the live refresh or an earlier final pass). Update those (ai) branches instead of adding the same topics again."]
      : [];
  const call = <S extends z.ZodType>(prompt: string, schema: S, system = SYSTEM_PROMPTS.meeting_final) =>
    runAiCall(deps, billTo, "meeting_final", (ai) =>
      ai.generate({
        feature: "meeting_final",
        model,
        effort: EFFORT.meeting_final,
        system,
        prompt,
        schema,
        maxTokens: FINAL_MAX_TOKENS,
        timeoutMs: FINAL_TIMEOUT_MS,
        maxRetries: FINAL_MAX_RETRIES,
      }),
    ).then((r) => {
      progress.answered++;
      return r;
    }) as Promise<z.infer<S>>;

  const review: ReviewItem[] = [];
  const schedules: ScheduleCandidate[] = [];
  const terms: TermReviewItem[] = [];
  const termsSeen = new Set<string>();
  const materials = await materialsForPrompt(db, meetingId, FINAL_MATERIAL_CHARS);
  const meetingDay = meetingDayOf(m);
  const attendees = [...nameOf.values()];
  const partials: MeetingReport[] = [];
  let current = rep?.final ?? rep?.interim ?? null;
  for (const [k, part] of parts.entries()) {
    const outline = withMap ? await loadOutline(deps, meetingId) : null;
    const where = parts.length > 1 ? [`This is part ${k + 1} of ${parts.length} of the meeting; lines are numbered within the part.`] : [];
    const out: Omit<z.infer<typeof FinalSchema>, "delta"> & { delta?: WireDeltaT } = withMap
      ? await call(
          finalPartPrompt({ lines: part.map(lineOf), report: current, outline, materials, meetingDay, hints: [...rerunHint(outline), ...where] }),
          FinalSchema,
        )
      : await call(
          finalPartPrompt({ lines: part.map(lineOf), report: current, outline: undefined, materials, meetingDay, hints: where }),
          FinalNoMapSchema,
          MEETING_FINAL_NO_MAP_SYSTEM,
        );
    const partial = cleanReport(out.report);
    partials.push(partial);
    current = partial;
    review.push(...reviewItems(out.review, part));
    terms.push(...termItems(out.terms ?? [], part, termsSeen));
    schedules.push(...cleanScheduleCandidates(out.schedules ?? [], part, { meetingDay, attendees }));
    const delta = withMap && out.delta ? toDelta(out.delta) : null;
    if (delta && outline && !deltaEmpty(delta)) {
      await writeMeetingMap(deps, meetingId, delta, {
        lineSpans: part.map((g) => ({ startMs: g.startMs, endMs: g.endMs })),
        mode: "final",
      });
    }
  }
  let report = partials[0];
  if (parts.length > 1) {
    const out = await call(
      [
        `<part_reports>\n${JSON.stringify(partials)}\n</part_reports>`,
        "These are the reports of the meeting's consecutive parts. Merge them into one final report of the whole meeting (no new facts).",
      ].join("\n\n"),
      MergeSchema,
    );
    report = cleanReport(out.report);
  }
  // the review as the carry left it (and as accepts during this pass changed it): decided items stay, fresh ones are added
  // read, merge and write under the row lock: an approve or accept landing in between is not reset to open
  const claimed = await db.transaction(async (tx) => {
    const [cur] = await tx.select().from(meetingReport).where(eq(meetingReport.meetingId, meetingId)).limit(1).for("update");
    // accepted terms (also ones accepted while this pass ran) hold in the new report too
    const fixed = termsInNewReport(report, mergeTermItems(cur?.termReview ?? [], terms, MAX_TERMS));
    await saveFinal(
      tx as unknown as DB, meetingId, fixed.report, mergeReviewItems(cur?.review ?? [], review, MAX_REVIEW_ITEMS), hashes.hash,
      mergeScheduleCandidates(cur?.schedules ?? [], schedules, MAX_SCHEDULES),
      { terms: fixed.terms, materialsHash: hashes.materials },
    );
    return o.claim ? claimCompletion(tx as unknown as DB, meetingId) : false;
  });
  // the model-made report is saved: mail the creator (best-effort, never throws; keyed by the run count)
  await notifyMeetingReport(db, meetingId);
  // M-1: names saved while this pass ran (it read speakerMap at its start) reach the report and its map branches.
  // A rename failure never fails the report.
  try {
    await renameSpeakersInReport(db, meetingId);
    await renameSpeakersInMap(deps, meetingId);
  } catch (e) {
    console.error(`[meetings] ${meetingId} speaker names not applied after the final pass`, e);
  }
  return { claimed };
}

/**
 * Replaces the final report and review (the attempt was counted already). The upsert's ON CONFLICT DO UPDATE takes
 * the row lock, so it waits for a running renameSpeakersInReport (select … for update) instead of racing it.
 * `hash` null keeps the stored finalHash; `schedules` undefined keeps the stored schedule candidates; `more.terms` and
 * `more.materialsHash` undefined keep the stored term review and materials hash.
 */
export async function saveFinal(
  db: DB,
  meetingId: string,
  report: MeetingReport,
  review: ReviewItem[],
  hash: string | null,
  schedules?: ScheduleCandidate[],
  more: { terms?: TermReviewItem[]; materialsHash?: string } = {},
) {
  const set = {
    final: report,
    review,
    ...(hash === null ? {} : { finalHash: hash }),
    ...(schedules ? { schedules } : {}),
    ...(more.terms ? { termReview: more.terms } : {}),
    ...(more.materialsHash !== undefined ? { materialsHash: more.materialsHash } : {}),
  };
  await db.insert(meetingReport).values({ meetingId, ...set }).onConflictDoUpdate({ target: meetingReport.meetingId, set });
}

// ── interim timer (one per meeting, not per socket) ─────────────────────────────────────────────────────

type InterimTimer = { handle: ReturnType<typeof setInterval> | null; busy: boolean };
const timers = new Map<string, InterimTimer>();

/** Interim period: `meeting.interimMinutes`; MEETING_INTERIM_SEC overrides it only with STT_FAKE=1 (e2e). */
export async function interimPeriodMs(db: DB): Promise<number> {
  const sec = Number(process.env.MEETING_INTERIM_SEC);
  if (process.env.STT_FAKE === "1" && Number.isFinite(sec) && sec > 0) return sec * 1000;
  return (await meetingSettings(db)).interimMinutes * 60_000;
}

/**
 * Starts the meeting's interim timer unless it already runs (a reconnect or replaced socket reuses it). A tick is
 * skipped while the previous run for that meeting is still in flight.
 */
export function startInterimTimer(meetingId: string, periodMs: () => Promise<number>, tick: () => Promise<unknown>): void {
  if (timers.has(meetingId)) return;
  const t: InterimTimer = { handle: null, busy: false };
  timers.set(meetingId, t);
  periodMs()
    .then((ms) => {
      if (timers.get(meetingId) !== t) return; // stopped meanwhile
      t.handle = setInterval(() => {
        if (t.busy) return;
        t.busy = true;
        tick()
          .catch((e) => console.error(`[meetings] ${meetingId} interim report failed`, e))
          .finally(() => void (t.busy = false));
      }, ms);
      t.handle.unref?.();
    })
    .catch((e) => {
      console.error(`[meetings] ${meetingId} interim timer not started`, e);
      if (timers.get(meetingId) === t) timers.delete(meetingId);
    });
}

/** Stops the meeting's interim timer (finish, shutdown). An in-flight run finishes; its delta is dropped. */
export function stopInterimTimer(meetingId: string): void {
  const t = timers.get(meetingId);
  if (!t) return;
  if (t.handle) clearInterval(t.handle);
  timers.delete(meetingId);
}

export const hasInterimTimer = (meetingId: string) => timers.has(meetingId);
