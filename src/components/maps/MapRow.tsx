import Link from "next/link";
import { Star, Users } from "lucide-react";
import { branchFor } from "@/lib/branch";
import { relativeTime } from "@/lib/format";
import type { MapListItem } from "@/server/services/maps";

/** Small mind-map glyph tinted by the map's project. */
function MapGlyph({ seed }: { seed: string }) {
  const hue = `var(--branch-${branchFor(seed)})`;
  return (
    <span
      aria-hidden
      className="grid size-10 shrink-0 place-items-center rounded-tile"
      style={{ background: `color-mix(in oklab, ${hue} 14%, var(--card))` }}
    >
      <svg viewBox="0 0 20 20" className="size-5" fill="none" stroke={hue} strokeLinecap="round">
        <path d="M5 10c3 0 3-5.5 6-5.5M5 10h6M5 10c3 0 3 5.5 6 5.5" strokeWidth="1.6" />
        <path d="M12 4.5h5M12 10h4M12 15.5h5" strokeWidth="2.4" />
        <circle cx="4" cy="10" r="2.6" fill={hue} stroke="none" />
      </svg>
    </span>
  );
}

export function MapRow({ m, showProject = true }: { m: MapListItem; showProject?: boolean }) {
  return (
    <li>
      <Link
        href={`/maps/${m.id}`}
        // The map page doesn't exist yet and a 404 prefetch never settles; revisit with the editor (Task 11).
        prefetch={false}
        data-testid="map-row"
        className="flex min-h-14 items-center gap-3 rounded-lg px-2 py-2 transition-colors duration-150 hover:bg-accent"
      >
        <MapGlyph seed={m.projectId} />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className="truncate font-medium">{m.title}</span>
            {m.isFavorite && <Star aria-label="즐겨찾기" className="size-3.5 shrink-0 fill-star text-star" />}
          </span>
          <span className="flex items-center gap-1.5 text-sm text-muted-foreground">
            {showProject && <span className="truncate">{m.projectName}</span>}
            {m.sharedWithMe && (
              <span className="inline-flex shrink-0 items-center gap-1">
                <Users aria-hidden className="size-3.5" />
                공유받음
              </span>
            )}
            {m.tags.slice(0, 2).map((t) => (
              <span key={t} className="hidden shrink-0 sm:inline">
                #{t}
              </span>
            ))}
          </span>
        </span>
        <span className="shrink-0 text-sm text-muted-foreground tabular-nums">{relativeTime(m.updatedAt)}</span>
      </Link>
    </li>
  );
}
