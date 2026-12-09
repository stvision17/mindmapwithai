import { LoaderCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { IN_QUEUE, isRetranscribing, statusLabel, type MeetingStatus } from "@/lib/meetings/view";

/** The meeting's state in the queue copy (Global Constraints); 「다시 받아쓰는 중」 for a done meeting queued again. */
export function StatusBadge({
  status,
  progress,
  error,
  source = "live",
  hasFinal = false,
  className,
}: {
  status: MeetingStatus;
  progress?: number;
  error?: string | null;
  source?: "live" | "upload";
  hasFinal?: boolean;
  className?: string;
}) {
  const busy = IN_QUEUE.includes(status) || status === "uploading";
  const again = isRetranscribing(status, hasFinal);
  const label = statusLabel({ status, progress, error: error ?? undefined }, source);
  const tone =
    status === "recording"
      ? "bg-destructive-soft text-destructive"
      : status === "failed"
        ? "bg-destructive-soft text-destructive"
        : status === "done"
          ? "bg-[color-mix(in_oklab,var(--success)_18%,var(--card))] text-foreground"
          : busy
            ? "bg-primary-soft text-primary-soft-foreground"
            : "bg-muted text-muted-foreground";
  return (
    <span
      data-testid="meeting-status"
      data-status={status}
      className={cn("inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs font-semibold whitespace-nowrap", tone, className)}
    >
      {status === "recording" && <span aria-hidden className="size-2 animate-pulse rounded-full bg-destructive" />}
      {busy && <LoaderCircle aria-hidden className="size-3.5 animate-spin" />}
      {again ? `다시 받아쓰는 중 · ${label}` : label}
    </span>
  );
}
