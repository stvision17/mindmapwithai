import type { CSSProperties, ReactNode } from "react";
import Link from "next/link";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { monthGrid, shiftMonth } from "@/lib/calendar";
import { toKstDay } from "@/server/time";
import { CalendarMore } from "./CalendarMore";

const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];
const VISIBLE = 3;
/** Fill mode, narrow screens (cells grow): two entries, then "+N개 더". Wide screens use the popover below. */
const VISIBLE_FILL = 2;

/**
 * Fill mode's day popover, placed inside the grid (its containing block) so it never leaves the calendar:
 * the top half of the weeks open downward under the cell's "+N개 더", the bottom half upward from the cell's
 * top; the two right-most columns align right. Max height is what's left of the grid that way.
 */
function popoverAt(i: number, rows: number) {
  const r = Math.floor(i / 7);
  const c = i % 7;
  const pct = (n: number) => `${(n * 100) / rows}%`;
  const down = r < rows / 2;
  return {
    className:
      "lg:absolute lg:z-20 lg:w-56 lg:top-(--pt) lg:bottom-(--pb) lg:left-(--pl) lg:right-(--pr) lg:max-h-(--pm) lg:pointer-coarse:top-(--ptc) lg:pointer-coarse:max-h-(--pmc) lg:group-open/more:overflow-y-auto lg:rounded-md lg:border lg:border-border lg:bg-card lg:p-1 lg:shadow-card",
    style: {
      // below the cell's padding, day number and summary (2.75rem tall on coarse pointers): 「접기」 stays clear
      "--pt": down ? `calc(${pct(r)} + 3.5rem)` : "auto",
      "--ptc": down ? `calc(${pct(r)} + 5rem)` : "auto",
      "--pb": down ? "auto" : pct(rows - r),
      "--pm": down ? `calc(${pct(rows - r)} - 3.75rem)` : `calc(${pct(r)} - 0.25rem)`,
      "--pmc": down ? `calc(${pct(rows - r)} - 5.25rem)` : `calc(${pct(r)} - 0.25rem)`,
      "--pl": c <= 4 ? `${(c * 100) / 7}%` : "auto",
      "--pr": c <= 4 ? "auto" : `${((6 - c) * 100) / 7}%`,
    } as CSSProperties,
  };
}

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
        className={cn("grid grid-cols-7 border-t border-border", fill && "h-full lg:relative")}
        // fill: the weeks share the height evenly (no scrolling); a busy day shows "+N개 더"
        style={fill ? { gridTemplateRows: `repeat(${grid.days.length / 7}, minmax(0, 1fr))` } : undefined}
      >
        {grid.days.map((d, i) => {
          const items = entriesByDay.get(d.day) ?? [];
          const visible = fill ? VISIBLE_FILL : VISIBLE;
          const rest = items.slice(visible);
          // fill on wide screens: a busy day shows one entry and "+N개 더", whose popover lists the whole day
          const pop = fill && items.length > 1;
          const isToday = d.day === today;
          return (
            <div
              key={d.day}
              data-testid="calendar-day"
              data-day={d.day}
              data-today={isToday ? "true" : undefined}
              className={cn(
                "min-h-24 min-w-0 space-y-0.5 border-border p-1 sm:min-h-28 sm:p-1.5",
                // fill: a column that wraps, so whatever doesn't fit wholly moves out of the clipped cell
                fill && "lg:flex lg:min-h-0 lg:flex-col lg:flex-wrap lg:content-start lg:gap-0.5 lg:space-y-0 lg:overflow-hidden lg:[&>*]:w-full lg:[&>*]:shrink-0",
                i % 7 !== 0 && "border-l",
                i >= 7 && "border-t",
                !d.inMonth && "bg-muted/50",
              )}
            >
              <div className="flex items-center justify-end sm:justify-between">
                <span
                  className={cn(
                    "grid min-w-6 place-items-center rounded-full px-1 text-xs tabular-nums",
                    isToday ? "h-6 bg-primary font-bold text-primary-foreground" : d.inMonth ? "text-foreground" : "text-muted-foreground/70",
                  )}
                >
                  {Number(d.day.slice(8))}
                </span>
                {/* beside the day number: a short cell can't push it out, and the entry gets the row below */}
                {pop && (
                  <CalendarMore
                    label={<>+{items.length - 1}<span className="sr-only">개 더</span></>}
                    className="hidden lg:block"
                    popover={popoverAt(i, grid.days.length / 7)}
                  >
                    {items}
                  </CalendarMore>
                )}
              </div>
              {items.slice(0, visible).map((node, k) => (
                <div key={k} className={cn(pop && k > 0 && "lg:hidden")}>
                  {node}
                </div>
              ))}
              {rest.length > 0 && (
                <CalendarMore label={`+${rest.length}개 더`} className={cn(fill && "lg:hidden")}>
                  {rest}
                </CalendarMore>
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
