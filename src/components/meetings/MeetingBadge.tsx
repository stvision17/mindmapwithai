import Link from "next/link";
import { cn } from "@/lib/utils";
import type { MeetingStatus } from "@/lib/meetings/view";
import { StatusBadge } from "./StatusBadge";

/** 🎙 + the meeting's state; always opens the meeting page (D3). Sits above a row's stretched link. */
export function MeetingBadge({ m, className }: { m: { id: string; status: MeetingStatus }; className?: string }) {
  return (
    <Link
      href={`/meetings/${m.id}`}
      data-testid="meeting-badge"
      className={cn("relative z-10 inline-flex min-h-8 shrink-0 items-center gap-1 rounded-full hover:opacity-80 pointer-coarse:min-h-11", className)}
    >
      <span aria-hidden>🎙</span>
      <span className="sr-only">회의</span>
      <StatusBadge status={m.status} />
    </Link>
  );
}

/** Where a map row leads: the map, or the meeting while it is being recorded (the record bar lives there). */
export const mapHref = (m: { id: string; meeting?: { id: string; status: MeetingStatus } }) =>
  m.meeting?.status === "recording" ? `/meetings/${m.meeting.id}` : `/maps/${m.id}`;
