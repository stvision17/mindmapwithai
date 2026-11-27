import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export function EmptyState({
  Icon,
  title,
  children,
  className,
}: {
  Icon: LucideIcon;
  title: string;
  children?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col items-center px-4 py-8 text-center", className)}>
      <span aria-hidden className="grid size-12 place-items-center rounded-full bg-primary-soft text-primary-soft-foreground">
        <Icon className="size-6" />
      </span>
      <p className="mt-3 font-semibold">{title}</p>
      {children && <div className="mt-1 max-w-xs text-sm text-muted-foreground">{children}</div>}
    </div>
  );
}
