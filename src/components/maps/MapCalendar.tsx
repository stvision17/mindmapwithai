import Link from "next/link";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { groupActivity, monthGrid, shiftMonth, type ActivityItem } from "@/lib/calendar";
import { toKstDay } from "@/server/time";

const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];
const VISIBLE = 3;

function Entry({ a }: { a: ActivityItem }) {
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
  const grid = monthGrid(month);
  const byDay = groupActivity(activity);
  const today = toKstDay(new Date());
  const [y, m] = month.split("-").map(Number);
  const navBtn =
    "grid size-11 place-items-center rounded-control border border-input bg-card text-foreground hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/35 focus-visible:outline-none";

  return (
    <section aria-label="달력" className="rounded-xl border border-border bg-card shadow-card">
      <header className="flex items-center gap-2 px-4 pt-4 pb-3">
        <h2 className="mr-auto text-[1.0625rem] tabular-nums" aria-live="polite">
          {y}년 {m}월
        </h2>
        <Link href={hrefFor(null)} className="inline-flex h-11 items-center rounded-control px-3 text-sm font-semibold text-primary hover:bg-accent">
          오늘
        </Link>
        <Link href={hrefFor(shiftMonth(month, -1))} aria-label="이전 달" className={navBtn}>
          <ChevronLeft aria-hidden className="size-5" />
        </Link>
        <Link href={hrefFor(shiftMonth(month, 1))} aria-label="다음 달" className={navBtn}>
          <ChevronRight aria-hidden className="size-5" />
        </Link>
      </header>

      <div className="grid grid-cols-7 border-t border-border text-center text-xs font-medium text-muted-foreground" aria-hidden>
        {WEEKDAYS.map((w, i) => (
          <div key={w} className={cn("py-2", i === 0 && "text-destructive")}>
            {w}
          </div>
        ))}
      </div>

      <div className="grid grid-cols-7 border-t border-border">
        {grid.days.map((d, i) => {
          const items = byDay.get(d.day) ?? [];
          const shown = items.slice(0, VISIBLE);
          const rest = items.slice(VISIBLE);
          const isToday = d.day === today;
          return (
            <div
              key={d.day}
              data-testid="calendar-day"
              data-day={d.day}
              data-today={isToday ? "true" : undefined}
              className={cn(
                "min-h-24 min-w-0 space-y-0.5 border-border p-1 sm:min-h-28 sm:p-1.5",
                i % 7 !== 0 && "border-l",
                i >= 7 && "border-t",
                !d.inMonth && "bg-muted/50",
              )}
            >
              <p className="flex justify-end sm:justify-start">
                <span
                  className={cn(
                    "grid min-w-6 place-items-center rounded-full px-1 text-xs tabular-nums",
                    isToday ? "h-6 bg-primary font-bold text-primary-foreground" : d.inMonth ? "text-foreground" : "text-muted-foreground/70",
                  )}
                >
                  {Number(d.day.slice(8))}
                </span>
              </p>
              {shown.map((a) => (
                <Entry key={`${a.mapId}-${a.kind}`} a={a} />
              ))}
              {rest.length > 0 && (
                <details className="group/more">
                  <summary className="flex min-h-7 cursor-pointer list-none items-center rounded-md px-1.5 text-xs font-medium text-primary hover:bg-accent pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
                    <span className="group-open/more:hidden">+{rest.length}개 더</span>
                    <span className="hidden group-open/more:inline">접기</span>
                  </summary>
                  <div className="space-y-0.5 pt-0.5">
                    {rest.map((a) => (
                      <Entry key={`${a.mapId}-${a.kind}`} a={a} />
                    ))}
                  </div>
                </details>
              )}
            </div>
          );
        })}
      </div>
      <p className="border-t border-border px-4 py-2.5 text-xs text-muted-foreground">
        <span aria-hidden>🧠</span> 그날 만든 맵 · <span aria-hidden>·</span> 그날 고친 맵 — 누르면 맵이 열려요.
      </p>
    </section>
  );
}
