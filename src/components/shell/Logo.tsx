import { cn } from "@/lib/utils";

/** Brand mark: a root node with three branches. */
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" aria-hidden className={cn("size-8 shrink-0", className)}>
      <rect width="32" height="32" rx="9" fill="var(--primary)" />
      <g stroke="var(--primary-foreground)" strokeWidth="2.2" strokeLinecap="round" fill="none">
        <path d="M11.5 16c4 0 4-7 9-7" />
        <path d="M11.5 16h9.5" />
        <path d="M11.5 16c4 0 4 7 9 7" />
      </g>
      <circle cx="10" cy="16" r="3.6" fill="var(--primary-foreground)" />
      <circle cx="22.5" cy="9" r="2.4" fill="var(--primary-foreground)" />
      <circle cx="23.5" cy="16" r="2.4" fill="var(--primary-foreground)" />
      <circle cx="22.5" cy="23" r="2.4" fill="var(--primary-foreground)" />
    </svg>
  );
}

export function Logo({ className, compact }: { className?: string; compact?: boolean }) {
  return (
    <span className={cn("inline-flex items-center gap-2.5", className)}>
      <LogoMark />
      {!compact && (
        <span className="leading-tight">
          <span className="block text-[0.625rem] font-bold tracking-[0.14em] text-muted-foreground">STVISION</span>
          <span className="block text-[1.0625rem] font-bold tracking-tight text-foreground">마인드맵</span>
        </span>
      )}
    </span>
  );
}
