import Link from "next/link";
import { formatDateTime, relativeTime } from "@/lib/format";
import type { MeetingOnlyRow } from "@/server/meetings/listing";
import { StatusBadge } from "@/components/meetings/StatusBadge";

function MicGlyph() {
  return (
    <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-tile bg-muted text-lg">
      🎙
    </span>
  );
}

/**
 * Meetings with no map the viewer can see (D1), in the look of the map list they sit in: `rows` (MapRow),
 * `cards` (MapCards) or `table` (MapTable). Bare <li>/<tr> items; each opens the meeting.
 */
export function MeetingOnlyRows({ rows, view, showProject = true }: { rows: MeetingOnlyRow[]; view: "rows" | "cards" | "table"; showProject?: boolean }) {
  return rows.map((r) =>
    view === "table" ? (
      <tr key={r.id} data-testid="meeting-only-row" className="transition-colors duration-150 hover:bg-accent/60">
        <td className="px-4 py-2">
          <div className="flex min-w-0 items-center gap-3">
            <MicGlyph />
            <div className="min-w-0">
              <Link href={`/meetings/${r.id}`} className="inline-flex min-h-11 max-w-full items-center truncate font-medium hover:underline">
                <span className="sr-only">회의 </span>
                <span className="truncate">{r.title}</span>
              </Link>
              <p className="-mt-1.5 flex items-center gap-1.5 text-sm text-muted-foreground">
                {showProject && <span className="truncate">{r.projectName}</span>}
                <StatusBadge status={r.status} source={r.source} className="h-6" />
              </p>
            </div>
          </div>
        </td>
        <td className="px-3 py-2" />
        <td className="px-3 py-2 text-sm whitespace-nowrap tabular-nums">{formatDateTime(r.updatedAt)}</td>
        <td className="px-2 py-1" />
      </tr>
    ) : view === "cards" ? (
      <li
        key={r.id}
        data-testid="meeting-only-row"
        className="relative flex min-h-36 flex-col overflow-hidden rounded-xl border border-border bg-card p-4 shadow-card transition-[box-shadow,transform,border-color] duration-200 focus-within:border-input hover:-translate-y-0.5 hover:border-input hover:shadow-raised"
      >
        <div className="flex items-start gap-3">
          <MicGlyph />
          <div className="min-w-0 flex-1">
            <Link
              href={`/meetings/${r.id}`}
              className="line-clamp-2 font-semibold outline-none after:absolute after:inset-0 after:content-[''] focus-visible:after:rounded-xl focus-visible:after:ring-3 focus-visible:after:ring-ring/35"
            >
              <span className="sr-only">회의 </span>
              {r.title}
            </Link>
            {showProject && <p className="mt-0.5 truncate text-sm text-muted-foreground">{r.projectName}</p>}
          </div>
        </div>
        <div className="mt-auto flex items-center justify-between gap-2 pt-4 text-sm text-muted-foreground tabular-nums">
          <StatusBadge status={r.status} source={r.source} />
          <span title={`수정 ${formatDateTime(r.updatedAt)}`}>{relativeTime(r.updatedAt)} 수정</span>
        </div>
      </li>
    ) : (
      <li key={r.id} data-testid="meeting-only-row">
        <Link href={`/meetings/${r.id}`} className="flex min-h-14 items-center gap-3 rounded-lg px-2 py-2 transition-colors duration-150 hover:bg-accent">
          <MicGlyph />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">
              <span className="sr-only">회의 </span>
              {r.title}
            </span>
            <span className="flex items-center gap-1.5 text-sm text-muted-foreground">
              {showProject && <span className="truncate">{r.projectName}</span>}
              <StatusBadge status={r.status} source={r.source} className="h-6" />
            </span>
          </span>
          <span className="shrink-0 text-sm text-muted-foreground tabular-nums">{relativeTime(r.updatedAt)}</span>
        </Link>
      </li>
    ),
  );
}
