import Link from "next/link";
import { Users } from "lucide-react";
import { branchFor } from "@/lib/branch";
import { formatDateTime, relativeTime } from "@/lib/format";
import { canDeleteMap } from "@/lib/mapViews";
import type { FolderMap } from "@/lib/mapViews";
import type { MapListItem } from "@/server/services/maps";
import { TEMPLATES, type TemplateKey } from "@/lib/mindmap/templates";
import { MapGlyph } from "./MapRow";
import { MapActions } from "./MapActions";
import { meetingStartFor, type MeetingAvailability } from "@/lib/mapViews";
import { MeetingOnlyRows } from "./MeetingOnlyRows";
import { mergeMeetingRows } from "@/lib/mapViews";
import type { MeetingOnlyRow } from "@/server/meetings/listing";
import { MeetingBadge, mapHref } from "@/components/meetings/MeetingBadge";

function templateLabel(key: string | null): string | null {
  return key && Object.prototype.hasOwnProperty.call(TEMPLATES, key) ? TEMPLATES[key as TemplateKey].label : null;
}

export function MapCards({
  maps,
  showProject = true,
  folders,
  meetingOnly = [],
  meeting,
}: {
  maps: MapListItem[];
  showProject?: boolean;
  folders?: FolderMap;
  meetingOnly?: MeetingOnlyRow[];
  /** 새로 만들기 meeting state: drives each row's 음성회의로 전환 button (absent = no button). */
  meeting?: MeetingAvailability;
}) {
  return (
    <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 min-[1700px]:grid-cols-4">
      {mergeMeetingRows(maps, meetingOnly).map((x) => {
        if ("meeting" in x) return <MeetingOnlyRows key={x.meeting.id} rows={[x.meeting]} view="cards" showProject={showProject} />;
        const m = x.map;
        const hue = `var(--branch-${branchFor(m.projectId)})`;
        const tpl = templateLabel(m.templateKey);
        return (
          <li
            key={m.id}
            data-testid="map-card"
            className="group relative flex min-h-36 flex-col overflow-hidden rounded-xl border border-border bg-card p-4 shadow-card transition-[box-shadow,transform,border-color] duration-200 focus-within:border-input hover:-translate-y-0.5 hover:border-input hover:shadow-raised"
          >
            <span aria-hidden className="absolute inset-x-0 top-0 h-(--stripe)" style={{ background: hue }} />
            <div className="flex items-start gap-3">
              <MapGlyph seed={m.projectId} />
              <div className="min-w-0 flex-1">
                {/* The title link stretches over the whole card; actions sit above it. */}
                <Link href={mapHref(m)} className="line-clamp-2 font-semibold break-words outline-none after:absolute after:inset-0 after:content-[''] focus-visible:after:ring-3 focus-visible:after:ring-ring/35 focus-visible:after:rounded-xl">
                  {m.title}
                </Link>
                <p className="mt-0.5 flex items-center gap-1.5 text-sm text-muted-foreground">
                  {showProject && <span className="truncate">{m.projectName}</span>}
                  {m.sharedWithMe && (
                    <span className="inline-flex shrink-0 items-center gap-1">
                      <Users aria-hidden className="size-3.5" />
                      공유받음
                    </span>
                  )}
                </p>
                {m.meeting && <MeetingBadge m={m.meeting} className="mt-1.5" />}
              </div>
              <MapActions
                key={String(m.isFavorite)}
                mapId={m.id}
                isFavorite={m.isFavorite}
                canDelete={canDeleteMap(m)}
                tags={m.tags}
                folderId={m.folderId}
                folders={canDeleteMap(m) ? (folders?.[m.projectId] ?? null) : null}
                canEditTags={m.access !== "viewer"}
                withMeeting={!!m.meeting}
                meetingStart={meetingStartFor(m, meeting)}
                className="relative z-10 -mt-2 -mr-2 shrink-0"
              />
            </div>
            <div className="mt-auto space-y-1 pt-4 text-sm text-muted-foreground">
              {(tpl || m.tags.length > 0) && (
                <p className="flex flex-wrap gap-x-2 gap-y-0.5">
                  {tpl && <span>{tpl}</span>}
                  {m.tags.slice(0, 3).map((t) => (
                    <span key={t}>#{t}</span>
                  ))}
                </p>
              )}
              <p className="flex items-center justify-between gap-2 tabular-nums">
                <span title={`작성 ${formatDateTime(m.createdAt)}`}>작성 {formatDateTime(m.createdAt)}</span>
                <span title={`수정 ${formatDateTime(m.updatedAt)}`}>{relativeTime(m.updatedAt)} 수정</span>
              </p>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
