import type { NodeData } from "./doc";

/** A node counts as "recently edited" for this long after its stamp. */
export const RECENT_MS = 3 * 24 * 3600_000;

/** Which highlight a node gets: its stamp kind, or null when unstamped or older than RECENT_MS. */
export function recentMark(node: NodeData, now: number): "ai" | "human" | null {
  if (!node.editedKind || node.editedAt === null) return null;
  return now - node.editedAt < RECENT_MS ? node.editedKind : null;
}

/** "방금" under a minute, then n분 / n시간 / n일 전. */
export function relativeAgo(ms: number): string {
  const min = Math.floor(Math.max(0, ms) / 60_000);
  if (min < 1) return "방금";
  if (min < 60) return `${min}분 전`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}시간 전`;
  return `${Math.floor(h / 24)}일 전`;
}

export function recentTitle(nickname: string | null, ms: number): string {
  return `${nickname ?? "알 수 없는 사용자"} · ${relativeAgo(ms)}`;
}
