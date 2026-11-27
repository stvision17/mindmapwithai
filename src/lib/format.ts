const KST = "Asia/Seoul";

/** "방금", "5분 전", "3시간 전", "어제", "4일 전", then "11월 2일" / "2025년 11월 2일". */
export function relativeTime(d: Date, now = new Date()): string {
  const s = Math.round((now.getTime() - d.getTime()) / 1000);
  if (s < 60) return "방금";
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  if (s < 86_400) return `${Math.floor(s / 3600)}시간 전`;
  const days = Math.floor(s / 86_400);
  if (days === 1) return "어제";
  if (days < 7) return `${days}일 전`;
  const sameYear = d.getFullYear() === now.getFullYear();
  return d.toLocaleDateString("ko-KR", { timeZone: KST, year: sameYear ? undefined : "numeric", month: "long", day: "numeric" });
}

/** "11월 27일 목요일" in KST. */
export function todayLabel(now = new Date()): string {
  return now.toLocaleDateString("ko-KR", { timeZone: KST, month: "long", day: "numeric", weekday: "long" });
}

export const ROLE_LABEL = { owner: "소유자", editor: "편집자", viewer: "보기 전용" } as const;

/** "11월 27일 14:05" in KST (year added when it is not the current one). */
export function formatDateTime(d: Date, now = new Date()): string {
  const sameYear = d.toLocaleDateString("en-CA", { timeZone: KST, year: "numeric" }) === now.toLocaleDateString("en-CA", { timeZone: KST, year: "numeric" });
  const date = d.toLocaleDateString("ko-KR", { timeZone: KST, year: sameYear ? undefined : "numeric", month: "long", day: "numeric" });
  const time = d.toLocaleTimeString("ko-KR", { timeZone: KST, hour: "2-digit", minute: "2-digit", hour12: false });
  return `${date} ${time}`;
}
