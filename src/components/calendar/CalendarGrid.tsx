import type { ReactNode } from "react";
import Link from "next/link";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { monthGrid, shiftMonth } from "@/lib/calendar";
import { toKstDay } from "@/server/time";

const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];
const VISIBLE = 3;
/** Fill mode: a week row is about a sixth of the panel, room for two entries and the "+N개 더" line. */
const VISIBLE_FILL = 2;

/**
 * Shared month grid (KST). Callers hand in the already-rendered entries per day
 * (each with its own key); overflow goes into a "+N개 더" disclosure.
 */
export function CalendarGrid({
  month,
  entriesByDay,
  hrefFor,
  legend,
  toolbar,
  fill = false,
}: {
  month: string;
  entriesByDay: ReadonlyMap<string, ReactNode[]>;
  /** Link to another month (null = the current month's default). */
  hrefFor: (month: string | null) => string;
  legend: ReactNode;
  /** Extra controls placed in the header, before the month buttons. */
  toolbar?: ReactNode;
  /** Fill the parent's height: the weeks share it, header and legend stay put. */
  fill?: boolean;
}) {
  const grid = monthGrid(month);
  const today = toKstDay(new Date());
  const [y, m] = month.split("-").map(Number);
  const navBtn =
    "grid size-11 place-items-center rounded-control border border-input bg-card text-foreground hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/35 focus-visible:outline-none";

  return (
    <section aria-label="달력" className={cn("rounded-xl border border-border bg-card shadow-card", fill && "flex h-full min-h-0 flex-col")}>
      <header className="flex flex-wrap items-center gap-2 px-4 pt-4 pb-3">
        <h2 className="mr-auto text-[1.0625rem] tabular-nums" aria-live="polite">
          {y}년 {m}월
        </h2>
        {toolbar}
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

      <div className={cn(fill && "min-h-0 flex-1")}>
      <div
        className={cn("grid grid-cols-7 border-t border-border", fill && "h-full")}
        // fill: the weeks share the height evenly (no scrolling); a busy day shows "+N개 더"
        style={fill ? { gridTemplateRows: `repeat(${grid.days.length / 7}, minmax(0, 1fr))` } : undefined}
      >
        {grid.days.map((d, i) => {
          const items = entriesByDay.get(d.day) ?? [];
          const visible = fill ? VISIBLE_FILL : VISIBLE;
          const shown = items.slice(0, visible);
          const rest = items.slice(visible);
          const isToday = d.day === today;
          return (
            <div
              key={d.day}
              data-testid="calendar-day"
              data-day={d.day}
              data-today={isToday ? "true" : undefined}
              className={cn(
                "min-h-24 min-w-0 space-y-0.5 border-border p-1 sm:min-h-28 sm:p-1.5",
                // fill: "+N개 더" moves up under the day number so a short cell never clips it
                fill && "lg:flex lg:min-h-0 lg:flex-col lg:gap-0.5 lg:space-y-0 lg:overflow-hidden",
                i % 7 !== 0 && "border-l",
                i >= 7 && "border-t",
                !d.inMonth && "bg-muted/50",
              )}
            >
              <p className={cn("flex justify-end sm:justify-start", fill && "lg:order-first")}>
                <span
                  className={cn(
                    "grid min-w-6 place-items-center rounded-full px-1 text-xs tabular-nums",
                    isToday ? "h-6 bg-primary font-bold text-primary-foreground" : d.inMonth ? "text-foreground" : "text-muted-foreground/70",
                  )}
                >
                  {Number(d.day.slice(8))}
                </span>
              </p>
              {shown}
              {rest.length > 0 && (
                <details className={cn("group/more", fill && "lg:order-[-1]")}>
                  <summary className="flex min-h-7 cursor-pointer list-none items-center rounded-md px-1.5 text-xs font-medium text-primary hover:bg-accent pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
                    <span className="group-open/more:hidden">+{rest.length}개 더</span>
                    <span className="hidden group-open/more:inline">접기</span>
                  </summary>
                  {/* fill: the cell can't grow on wide screens, so the rest opens as a popover over the grid
                      (absolute with no positioned ancestor in the cell escapes the cell's overflow clip) */}
                  <div className={cn("space-y-0.5 pt-0.5", fill && "lg:absolute lg:z-20 lg:max-h-64 lg:w-56 lg:group-open/more:overflow-y-auto lg:rounded-md lg:border lg:border-border lg:bg-card lg:p-1 lg:shadow-card")}>
                    {rest}
                  </div>
                </details>
              )}
            </div>
          );
        })}
      </div>
      </div>
      <p className="border-t border-border px-4 py-2.5 text-xs text-muted-foreground">{legend}</p>
    </section>
  );
}
