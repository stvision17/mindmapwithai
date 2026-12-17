/** Schedule helpers shared by server pages and client components. Days are KST 'YYYY-MM-DD'. */

export type ScheduleStatus = "planned" | "in_progress" | "done";

export const STATUS_LABEL: Record<ScheduleStatus, string> = {
  planned: "예정",
  in_progress: "진행 중",
  done: "완료",
};

export const STATUS_ORDER: ScheduleStatus[] = ["planned", "in_progress", "done"];

export interface DayItem {
  id: string;
  startDate: string;
  endDate: string;
}

/** Every day of the item that falls inside [from, to]. */
export function daysWithin(item: DayItem, from: string, to: string): string[] {
  const out: string[] = [];
  const start = item.startDate > from ? item.startDate : from;
  const end = item.endDate < to ? item.endDate : to;
  for (let t = Date.parse(`${start}T00:00:00Z`); t <= Date.parse(`${end}T00:00:00Z`); t += 86_400_000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

export type ScheduleSort = "start" | "end" | "title" | "status";

export function parseSort(raw: string | undefined | null): ScheduleSort {
  return raw === "end" || raw === "title" || raw === "status" ? raw : "start";
}

export function sortItems<T extends { title: string; startDate: string; endDate: string; status: ScheduleStatus }>(items: T[], sort: ScheduleSort): T[] {
  const by: Record<ScheduleSort, (a: T, b: T) => number> = {
    start: (a, b) => a.startDate.localeCompare(b.startDate) || a.endDate.localeCompare(b.endDate),
    end: (a, b) => a.endDate.localeCompare(b.endDate) || a.startDate.localeCompare(b.startDate),
    title: (a, b) => a.title.localeCompare(b.title, "ko"),
    status: (a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || a.startDate.localeCompare(b.startDate),
  };
  return [...items].sort(by[sort]);
}
