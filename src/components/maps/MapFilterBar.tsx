import Link from "next/link";
import { Star } from "lucide-react";
import { cn } from "@/lib/utils";
import { viewHref, type MapView } from "@/lib/mapViews";
import type { MapFilters } from "@/lib/mapFilters";
import { NewFolderButton } from "./NewFolderButton";

const chip =
  "inline-flex h-10 items-center gap-1.5 rounded-full border px-3.5 text-sm font-medium transition-colors duration-150 pointer-coarse:h-11 focus-visible:ring-3 focus-visible:ring-ring/35 focus-visible:outline-none";
const on = "border-primary bg-primary-soft text-primary-soft-foreground";
const off = "border-input bg-card text-muted-foreground hover:bg-accent hover:text-foreground";

/** Favorites toggle, tag chips and (on project pages) folder chips. Everything lives in the URL. */
export function MapFilterBar({
  basePath,
  view,
  query,
  filters,
  tags,
  folders,
  projectId,
  canCreateFolder,
}: {
  basePath: string;
  view: MapView;
  query?: string;
  filters: MapFilters;
  tags: string[];
  folders?: { id: string; name: string }[];
  projectId?: string;
  canCreateFolder?: boolean;
}) {
  const href = (patch: Partial<Record<"tag" | "fav" | "folder", string | undefined>>) => {
    const next = { tag: filters.tag, fav: filters.fav ? "1" : undefined, folder: filters.folder, ...patch };
    return viewHref(basePath, { view, extra: { query, ...next } });
  };
  const hasFilter = filters.tag || filters.fav || filters.folder;

  return (
    <div data-testid="map-filters" className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Link href={href({ fav: filters.fav ? undefined : "1" })} aria-pressed={!!filters.fav} className={cn(chip, filters.fav ? on : off)}>
          <Star aria-hidden className={cn("size-4", filters.fav && "fill-star text-star")} />
          즐겨찾기만
        </Link>
        {tags.length > 0 && (
          <span role="group" aria-label="태그로 거르기" className="contents">
            {tags.map((t) => {
              const active = filters.tag?.toLowerCase() === t.toLowerCase();
              return (
                <Link key={t} href={href({ tag: active ? undefined : t })} aria-pressed={active} className={cn(chip, active ? on : off)}>
                  #{t}
                </Link>
              );
            })}
          </span>
        )}
        {hasFilter && (
          <Link href={viewHref(basePath, { view, extra: { query } })} className="inline-flex h-10 items-center px-2 text-sm font-medium text-primary hover:underline pointer-coarse:h-11">
            필터 지우기
          </Link>
        )}
      </div>
      {folders && (
        <div className="flex flex-wrap items-center gap-2">
          <span role="group" aria-label="폴더로 거르기" className="contents">
            <Link href={href({ folder: undefined })} aria-pressed={!filters.folder} className={cn(chip, !filters.folder ? on : off)}>
              전체
            </Link>
            {folders.map((f) => (
              <Link key={f.id} href={href({ folder: f.id })} aria-pressed={filters.folder === f.id} className={cn(chip, filters.folder === f.id ? on : off)}>
                📁 {f.name}
              </Link>
            ))}
            {folders.length > 0 && (
              <Link href={href({ folder: "none" })} aria-pressed={filters.folder === "none"} className={cn(chip, filters.folder === "none" ? on : off)}>
                폴더 없음
              </Link>
            )}
          </span>
          {canCreateFolder && projectId && <NewFolderButton projectId={projectId} />}
        </div>
      )}
    </div>
  );
}
