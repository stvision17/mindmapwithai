"use client";

import { cn } from "@/lib/utils";

/**
 * On/off switch with a visible label (the track and thumb of the schedule page's 「맵 기록 보기」). Keeps the
 * 44px touch height. `disabled` locks it in its current state.
 */
export function Switch({
  checked,
  onCheckedChange,
  label,
  disabled = false,
  title,
  className,
}: {
  checked: boolean;
  onCheckedChange?: (next: boolean) => void;
  label: string;
  disabled?: boolean;
  title?: string;
  className?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      title={title}
      onClick={() => onCheckedChange?.(!checked)}
      className={cn(
        "inline-flex h-11 cursor-pointer items-center gap-2 rounded-control px-1.5 text-sm font-medium whitespace-nowrap hover:bg-accent disabled:cursor-not-allowed disabled:opacity-70 disabled:hover:bg-transparent",
        className,
      )}
    >
      <span aria-hidden className={cn("relative h-5 w-9 shrink-0 rounded-full transition-colors", checked ? "bg-primary" : "bg-muted-foreground/40")}>
        <span className={cn("absolute top-0.5 size-4 rounded-full bg-white shadow transition-[left]", checked ? "left-[1.125rem]" : "left-0.5")} />
      </span>
      {label}
    </button>
  );
}
