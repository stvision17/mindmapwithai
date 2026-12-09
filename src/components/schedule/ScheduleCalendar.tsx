import Link from "next/link";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { monthGrid } from "@/lib/calendar";
import { daysWithin, STATUS_LABEL } from "@/lib/schedule";
import type { CalendarEntry, ScheduleRow } from "@/server/services/schedule";
import type { CalendarMeeting } from "@/server/meetings/service";
import { CalendarGrid } from "@/components/calendar/CalendarGrid";
import { MapActivityEntry } from "@/components/maps/MapCalendar";

const STATUS_TONE = {
  planned: "border border-border bg-card text-foreground",
  in_progress: "bg-primary-soft font-semibold text-primary-soft-foreground",
  done: "bg-muted text-muted-foreground line-through",
} as const;

function ScheduleEntry({ item, day }: { item: ScheduleRow; day: string }) {
  const cls = cn(
    "flex min-h-7 items-center gap-1 rounded-md px-1.5 text-xs leading-tight pointer-coarse:min-h-11 sm:text-[0.8125rem]",
    STATUS_TONE[item.status],
  );
  const body = (
    <>
      <span aria-hidden className="shrink-0">
        {day === item.startDate ? "▸" : "·"}
      </span>
      <span className="sr-only">{`${STATUS_LABEL[item.status]}: `}</span>
      <span className="truncate">{item.title}</span>
    </>
  );
  const common = {
    "data-testid": "schedule-entry",
    "data-status": item.status,
    title: `${item.title} (${STATUS_LABEL[item.status]}${item.assignee ? ` · ${item.assignee}` : ""})`,
    className: cls,
  };
  return item.mapId ? (
    <Link href={`/maps/${item.mapId}`} {...common} className={cn(cls, "hover:brightness-95")}>
      {body}
    </Link>
  ) : (
    <div {...common}>{body}</div>
  );
}

function MeetingEntry({ m }: { m: CalendarMeeting }) {
  return (
    <Link
      href={`/meetings/${m.id}`}
      data-testid="meeting-entry"
      title={`회의: ${m.title}`}
      className="flex min-h-7 items-center gap-1 rounded-md bg-accent px-1.5 text-xs leading-tight hover:brightness-95 pointer-coarse:min-h-11 sm:text-[0.8125rem]"
    >
      <span aria-hidden className="shrink-0">🎙</span>
      <span className="sr-only">회의: </span>
      <span className="truncate">{m.title}</span>
    </Link>
  );
}

/** Month calendar of schedule items (every covered day) plus, optionally, meetings and map created/edited records. */
export function ScheduleCalendar({
  month,
  entries,
  meetings,
  mapActivity = true,
  hrefFor,
  toolbar,
  fill,
}: {
  month: string;
  entries: CalendarEntry[];
  meetings?: CalendarMeeting[];
  /** Whether `entries` carry map created/edited records (only changes the legend). */
  mapActivity?: boolean;
  hrefFor: (month: string | null) => string;
  toolbar?: ReactNode;
  fill?: boolean;
}) {
  const { from, to } = monthGrid(month);
  const byDay = new Map<string, ReactNode[]>();
  const push = (day: string, node: ReactNode) => byDay.set(day, [...(byDay.get(day) ?? []), node]);
  // Schedule items first, then created maps, then edited maps.
  for (const e of entries) {
    if (e.kind !== "schedule") continue;
    for (const day of daysWithin(e.item, from, to)) push(day, <ScheduleEntry key={`s-${e.item.id}`} item={e.item} day={day} />);
  }
  for (const m of meetings ?? []) push(m.day, <MeetingEntry key={`m-${m.id}`} m={m} />);
  for (const kind of ["mapCreated", "mapEdited"] as const) {
    for (const e of entries) {
      if (e.kind !== kind) continue;
      push(e.day, <MapActivityEntry key={`${e.mapId}-${kind}`} a={{ day: e.day, mapId: e.mapId, title: e.title, kind: kind === "mapCreated" ? "created" : "edited" }} />);
    }
  }
  return (
    <CalendarGrid
      month={month}
      entriesByDay={byDay}
      hrefFor={hrefFor}
      toolbar={toolbar}
      fill={fill}
      legend={
        <>
          <span aria-hidden>▸</span> 일정 시작
          {meetings && (
            <>
              {" · "}
              <span aria-hidden>🎙</span> 회의
            </>
          )}
          {mapActivity && (
            <>
              {" · "}
              <span aria-hidden>🧠</span> 만든 맵 · <span aria-hidden>·</span> 고친 맵
            </>
          )}
          {meetings ? " — 누르면 맵이나 회의가 열려요." : " — 맵이 연결된 일정은 누르면 맵이 열려요."}
        </>
      }
    />
  );
}
