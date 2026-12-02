import type { MeetingReport, ReviewItem, TermChange, TermReviewItem } from "./types";

/**
 * The review after a re-run (spec 5.5): every item the user already decided (accepted or reverted, edited ones
 * included) stays; the re-run's fresh items are added unless a kept decided item covers the same words in the same
 * segment (same seq and the same `original`, or the fresh item's words are the kept item's suggestion, or the same
 * suggestion). Kept open items are replaced by the fresh ones. Kept items come first; the result is capped at `max`.
 */
export function mergeReviewItems(kept: ReviewItem[], fresh: ReviewItem[], max: number): ReviewItem[] {
  const decided = kept.filter((r) => r.state !== "open");
  const covered = (f: ReviewItem) =>
    decided.some(
      (d) =>
        d.seq === f.seq &&
        (d.original === f.original ||
          (d.suggestion !== undefined && (d.suggestion === f.original || d.suggestion === f.suggestion))),
    );
  return [...decided, ...fresh.filter((f) => !covered(f))].slice(0, max);
}

/**
 * The 🟣 term review after a re-run (spec 5.5): decided items (accepted, skipped, reverted) stay; a fresh item whose
 * `from` a decided item already has is dropped; kept open items are replaced by the fresh ones. Capped at `max`.
 */
export function mergeTermItems(kept: TermReviewItem[], fresh: TermReviewItem[], max = 30): TermReviewItem[] {
  const decided = kept.filter((t) => t.state !== "open");
  const seen = new Set(decided.map((t) => t.from));
  return [...decided, ...fresh.filter((f) => !seen.has(f.from))].slice(0, max);
}

const WORD = /[A-Za-z0-9]/;

/**
 * Where `from` is replaced in `text`: plain text (never a pattern), left to right, never overlapping. When `to` contains
 * `from` (테스트 → 테스트(용어)), the places where `to` already stands are skipped, so fixed words never change twice.
 * A `from` that starts (ends) with an ASCII letter or digit only matches where the character before (after) is not
 * one: AP → API leaves APP alone. Korean has no such boundary (대시 inside 대시보드 still matches).
 */
function termPlaces(text: string, from: string, to: string): number[] {
  if (!from) return [];
  const fixed: [number, number][] = [];
  if (to.includes(from)) {
    for (let i = text.indexOf(to); i >= 0; i = text.indexOf(to, i + to.length)) fixed.push([i, i + to.length]);
  }
  const wordStart = WORD.test(from[0]);
  const wordEnd = WORD.test(from[from.length - 1]);
  const places: number[] = [];
  let i = text.indexOf(from);
  while (i >= 0) {
    const end = i + from.length;
    const ok =
      !fixed.some(([a, b]) => i < b && end > a) &&
      !(wordStart && i > 0 && WORD.test(text[i - 1])) &&
      !(wordEnd && end < text.length && WORD.test(text[end]));
    if (ok) {
      places.push(i);
      i = text.indexOf(from, end);
    } else i = text.indexOf(from, i + 1);
  }
  return places;
}

/** `from` → `to` at every place termPlaces finds (plain text, applied once; see there). */
export function replaceTerm(text: string, from: string, to: string): string {
  const places = termPlaces(text, from, to);
  if (!places.length) return text;
  let out = "";
  let at = 0;
  for (const p of places) {
    out += text.slice(at, p) + to;
    at = p + from.length;
  }
  return out + text.slice(at);
}

/** How many times replaceTerm would replace `from` in `text` (0 for text already fixed). */
export function countTerm(text: string, from: string, to: string): number {
  return termPlaces(text, from, to).length;
}

/** Every string of a report with its path ("summary.0", "decisions.1", "todos.2.task"). */
export function reportStrings(r: MeetingReport): [string, string][] {
  const out: [string, string][] = [];
  r.summary.forEach((s, i) => out.push([`summary.${i}`, s]));
  r.decisions.forEach((s, i) => out.push([`decisions.${i}`, s]));
  r.todos.forEach((t, i) => {
    for (const k of ["task", "owner", "due"] as const) {
      const v = t[k];
      if (typeof v === "string") out.push([`todos.${i}.${k}`, v]);
    }
  });
  return out;
}

/** A copy of the report with the string at `path` set to `value` (a path that does not exist is skipped). */
export function setReportString(r: MeetingReport, path: string, value: string): MeetingReport {
  const [list, i, k] = path.split(".");
  const n = Number(i);
  if (list === "summary" || list === "decisions") {
    if (!(n < r[list].length)) return r;
    return { ...r, [list]: r[list].map((s, j) => (j === n ? value : s)) };
  }
  if (list === "todos" && (k === "task" || k === "owner" || k === "due") && n < r.todos.length) {
    return { ...r, todos: r.todos.map((t, j) => (j === n ? { ...t, [k]: value } : t)) };
  }
  return r;
}

export const reportString = (r: MeetingReport, path: string) => reportStrings(r).find(([p]) => p === path)?.[1];

/** One term over every report string: the new report and the exact changes. */
export function termInReport(r: MeetingReport, from: string, to: string): { report: MeetingReport; changes: TermChange[] } {
  let report = r;
  const changes: TermChange[] = [];
  for (const [path, s] of reportStrings(r)) {
    if (!countTerm(s, from, to)) continue;
    const after = replaceTerm(s, from, to);
    report = setReportString(report, path, after);
    changes.push({ key: path, before: s, after });
  }
  return { report, changes };
}

/**
 * The accepted terms applied to a newly made report (a final pass that ran while, or after, terms were accepted would
 * otherwise bring `from` back). Each accepted item's `applied.report` becomes the changes made to this report.
 */
export function termsInNewReport(r: MeetingReport, terms: TermReviewItem[]): { report: MeetingReport; terms: TermReviewItem[] } {
  let report = r;
  const out = terms.map((t) => {
    if (t.state !== "accepted") return t;
    const done = termInReport(report, t.from, t.to);
    report = done.report;
    return { ...t, applied: { segments: t.applied?.segments ?? [], report: done.changes, nodes: t.applied?.nodes ?? [] } };
  });
  return { report, terms: out };
}
