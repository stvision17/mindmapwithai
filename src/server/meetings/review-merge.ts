import type { ReviewItem, TermReviewItem } from "./types";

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

/**
 * `from` → `to` everywhere in `text`, as plain text (never a pattern). When `to` contains `from` (테스트 → 테스트(용어)),
 * the text is split on `to` first and `from` is replaced only between those pieces, so already-fixed words are never
 * changed twice.
 */
export function replaceTerm(text: string, from: string, to: string): string {
  if (!from) return text;
  if (!to.includes(from)) return text.split(from).join(to);
  return text
    .split(to)
    .map((piece) => piece.split(from).join(to))
    .join(to);
}

/** How many times replaceTerm would replace `from` in `text` (0 for text already fixed). */
export function countTerm(text: string, from: string, to: string): number {
  if (!from) return 0;
  const pieces = to.includes(from) ? text.split(to) : [text];
  return pieces.reduce((n, piece) => n + piece.split(from).length - 1, 0);
}
