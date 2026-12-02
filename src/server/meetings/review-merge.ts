import type { ReviewItem } from "./types";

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
