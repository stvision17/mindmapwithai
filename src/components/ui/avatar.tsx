import { cn } from "@/lib/utils";
import { branchFor } from "@/lib/branch";

/** Initial-letter avatar tinted by a stable branch hue. */
export function Avatar({ name, seed, className }: { name: string; seed?: string; className?: string }) {
  const b = branchFor(seed ?? name);
  return (
    <span
      aria-hidden
      className={cn("inline-grid size-9 shrink-0 place-items-center rounded-full text-sm font-bold", className)}
      style={{
        backgroundColor: `color-mix(in oklab, var(--branch-${b}) 20%, var(--card))`,
        color: `color-mix(in oklab, var(--branch-${b}), black 45%)`,
      }}
    >
      {name.trim().slice(0, 1).toUpperCase() || "?"}
    </span>
  );
}
