import Link from "next/link";
import { CalendarDays, LayoutGrid, List, Map as MapIcon, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import type { ActivityItem } from "@/lib/calendar";
import { viewHref, type FolderMap, type MapView } from "@/lib/mapViews";
import type { MapListItem } from "@/server/services/maps";
import type { MeetingOnlyRow } from "@/server/meetings/listing";
import { EmptyState } from "@/components/ui/empty";
import { MapCards } from "./MapCards";
import type { MeetingAvailability } from "@/lib/mapViews";
import { MapTable } from "./MapTable";
import { MapCalendar } from "./MapCalendar";

const VIEWS: { key: MapView; label: string; Icon: LucideIcon }[] = [
  { key: "cards", label: "카드", Icon: LayoutGrid },
  { key: "list", label: "목록", Icon: List },
  { key: "calendar", label: "달력", Icon: CalendarDays },
];

/** Cards / list / calendar switcher; the choice lives in the URL (?view=) so it survives reloads. */
export function ViewSwitch({
  view,
  basePath,
  month,
  extra,
}: {
  view: MapView;
  basePath: string;
  month?: string;
  extra?: Record<string, string | undefined>;
}) {
  return (
    <nav aria-label="보기 방식" className="inline-flex rounded-control border border-input bg-card p-0.5">
      {VIEWS.map(({ key, label, Icon }) => (
        <Link
          key={key}
          href={viewHref(basePath, { view: key, month: key === "calendar" ? month : undefined, extra })}
          aria-current={view === key ? "page" : undefined}
          className={cn(
            "inline-flex h-10 min-w-[4.5rem] items-center justify-center gap-1.5 rounded-[calc(var(--control-radius)-2px)] px-3 text-sm font-semibold transition-colors duration-150 pointer-coarse:h-11",
            view === key ? "bg-primary-soft text-primary-soft-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground",
          )}
        >
          <Icon aria-hidden className="size-4" />
          {label}
        </Link>
      ))}
    </nav>
  );
}

/** Body of a map collection in the chosen view. */
export function MapListView({
  view,
  maps,
  activity,
  month,
  basePath,
  extra,
  showProject = true,
  emptyTitle = "아직 맵이 없어요",
  emptyHint,
  folders,
  meetingOnly = [],
  meeting,
}: {
  view: MapView;
  maps: MapListItem[];
  activity: ActivityItem[];
  month: string;
  basePath: string;
  extra?: Record<string, string | undefined>;
  showProject?: boolean;
  emptyTitle?: string;
  emptyHint?: string;
  folders?: FolderMap;
  /** 🎙 rows of meetings with no visible map; the calendar ignores them. */
  meetingOnly?: MeetingOnlyRow[];
  /** Meeting state for each row's 음성회의로 전환 button (absent = no button). */
  meeting?: MeetingAvailability;
}) {
  return (
    <div data-testid="map-view" data-view={view}>
      {view === "calendar" ? (
        <MapCalendar month={month} activity={activity} hrefFor={(mo) => viewHref(basePath, { view: "calendar", month: mo ?? undefined, extra })} />
      ) : maps.length + meetingOnly.length === 0 ? (
        <EmptyState Icon={MapIcon} title={emptyTitle} className="rounded-xl border border-dashed border-border bg-card py-12">
          {emptyHint}
        </EmptyState>
      ) : view === "list" ? (
        <MapTable maps={maps} showProject={showProject} folders={folders} meetingOnly={meetingOnly} meeting={meeting} />
      ) : (
        <MapCards maps={maps} showProject={showProject} folders={folders} meetingOnly={meetingOnly} meeting={meeting} />
      )}
    </div>
  );
}
