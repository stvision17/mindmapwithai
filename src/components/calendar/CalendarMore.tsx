"use client";

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * A day's "+N개 더" disclosure. One open at a time (shared `name`); Esc closes it and returns focus to
 * its summary, a click outside closes it. `popover` places the list over the grid (see CalendarGrid).
 */
export function CalendarMore({
  label,
  className,
  popover,
  children,
}: {
  label: string;
  className?: string;
  popover?: { className: string; style: CSSProperties };
  children: ReactNode;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!open || !el) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      el.open = false;
      el.querySelector("summary")?.focus();
    };
    const onDown = (e: PointerEvent) => {
      if (!el.contains(e.target as Node)) el.open = false;
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [open]);

  return (
    <details ref={ref} name="cal-more" onToggle={(e) => setOpen(e.currentTarget.open)} className={cn("group/more", className)}>
      <summary className="flex min-h-7 cursor-pointer list-none items-center rounded-md px-1.5 text-xs font-medium text-primary hover:bg-accent pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
        <span className="group-open/more:hidden">{label}</span>
        <span className="hidden group-open/more:inline">접기</span>
      </summary>
      <div className={cn("space-y-0.5 pt-0.5", popover?.className)} style={popover?.style} data-testid={popover ? "calendar-more-popover" : undefined}>
        {children}
      </div>
    </details>
  );
}
