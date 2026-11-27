import Link from "next/link";
import { cn } from "@/lib/utils";
import { groupActivity, type ActivityItem } from "@/lib/calendar";
import { CalendarGrid } from "@/components/calendar/CalendarGrid";

export function MapActivityEntry({ a }: { a: ActivityItem }) {
  const created = a.kind === "created";
  return (
    <Link
      href={`/maps/${a.mapId}`}
      data-testid="calendar-entry"
      data-kind={a.kind}
      title={`${created ? "작성" : "수정"}: ${a.title}`}
      className={cn(
        "flex min-h-7 items-center gap-1 rounded-md px-1.5 text-xs leading-tight transition-colors duration-150 pointer-coarse:min-h-11 sm:text-[0.8125rem]",
        created
          ? "bg-primary-soft font-semibold text-primary-soft-foreground hover:bg-[color-mix(in_oklab,var(--primary-soft),var(--primary)_14%)]"
          : "text-muted-foreground hover:bg-accent hover:text-foreground",
      )}
    >
      <span aria-hidden className="shrink-0">
        {created ? "🧠" : "·"}
      </span>
      <span className="sr-only">{created ? "작성: " : "수정: "}</span>
      <span className="truncate">{a.title}</span>
    </Link>
  );
}

/** Month calendar of map activity: 🧠 = created that day, · = edited that day. Days are KST. */
export function MapCalendar({
  month,
  activity,
  hrefFor,
}: {
  month: string;
  activity: ActivityItem[];
  /** Link to another month (null = the current month's default). */
  hrefFor: (month: string | null) => string;
}) {
  const entriesByDay = new Map<string, React.ReactNode[]>();
  for (const [day, list] of groupActivity(activity)) {
    entriesByDay.set(day, list.map((a) => <MapActivityEntry key={`${a.mapId}-${a.kind}`} a={a} />));
  }
  return (
    <CalendarGrid
      month={month}
      entriesByDay={entriesByDay}
      hrefFor={hrefFor}
      legend={
        <>
          <span aria-hidden>🧠</span> 그날 만든 맵 · <span aria-hidden>·</span> 그날 고친 맵 — 누르면 맵이 열려요.
        </>
      }
    />
  );
}
