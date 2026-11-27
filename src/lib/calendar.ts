/** Calendar helpers. All days are KST 'YYYY-MM-DD' strings (UTC date maths on them is safe). */

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
const kstMonth = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit" });

export interface ActivityItem {
  day: string;
  mapId: string;
  title: string;
  kind: "created" | "edited";
}

/** A valid 'YYYY-MM', else the current KST month. */
export function parseMonth(raw: string | undefined | null, now = new Date()): string {
  if (raw && MONTH.test(raw)) return raw;
  return kstMonth.format(now); // "2026-11"
}

export function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

const iso = (d: Date) => d.toISOString().slice(0, 10);

/** Sunday-first weeks covering the month. */
export function monthGrid(month: string): { days: { day: string; inMonth: boolean }[]; from: string; to: string } {
  const [y, m] = month.split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1, 1));
  const last = new Date(Date.UTC(y, m, 0));
  const start = new Date(first);
  start.setUTCDate(1 - first.getUTCDay());
  const end = new Date(last);
  end.setUTCDate(last.getUTCDate() + (6 - last.getUTCDay()));
  const days: { day: string; inMonth: boolean }[] = [];
  for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    days.push({ day: iso(d), inMonth: d.getUTCMonth() === m - 1 });
  }
  return { days, from: days[0].day, to: days[days.length - 1].day };
}

/** Per-day activity; within a day, created entries come first. */
export function groupActivity(items: ActivityItem[]): Map<string, ActivityItem[]> {
  const out = new Map<string, ActivityItem[]>();
  for (const it of items) {
    const list = out.get(it.day) ?? [];
    list.push(it);
    out.set(it.day, list);
  }
  for (const list of out.values()) list.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "created" ? -1 : 1));
  return out;
}
