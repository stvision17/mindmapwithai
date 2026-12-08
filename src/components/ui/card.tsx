import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export function Card({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("rounded-xl border border-border bg-card text-card-foreground shadow-card", className)} {...props} />;
}

/** Section block with a title row; `action` sits at the right of the title. */
export function Panel({
  title,
  description,
  action,
  className,
  bodyClassName,
  children,
  ...props
}: { title: string; description?: string; action?: React.ReactNode; bodyClassName?: string } & Omit<HTMLAttributes<HTMLElement>, "title">) {
  return (
    <section className={cn("rounded-xl border border-border bg-card text-card-foreground shadow-card", className)} {...props}>
      <header className="flex items-start justify-between gap-3 px-5 pt-5 pb-3">
        <div className="min-w-0">
          <h2 className="text-[1.0625rem]">{title}</h2>
          {description && <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>}
        </div>
        {action}
      </header>
      <div className={cn("px-5 pb-5", bodyClassName)}>{children}</div>
    </section>
  );
}
