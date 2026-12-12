import Link from "next/link";
import { Users } from "lucide-react";
import { formatDateTime } from "@/lib/format";
import { canDeleteMap } from "@/lib/mapViews";
import type { FolderMap } from "@/lib/mapViews";
import type { MapListItem } from "@/server/services/maps";
import { MapGlyph } from "./MapRow";
import { MapActions } from "./MapActions";
import { meetingStartFor, type MeetingAvailability } from "@/lib/mapViews";
import { MeetingOnlyRows } from "./MeetingOnlyRows";
import { mergeMeetingRows } from "@/lib/mapViews";
import type { MeetingOnlyRow } from "@/server/meetings/listing";
import { MeetingBadge, mapHref } from "@/components/meetings/MeetingBadge";

/** Date-sorted list (rows arrive sorted by last update, newest first). */
export function MapTable({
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
    <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-card">
      <table className="w-full min-w-[34rem] border-collapse text-left">
        <caption className="sr-only">맵 목록 (최근에 고치거나 연 순서)</caption>
        <thead>
          <tr className="border-b border-border text-sm text-muted-foreground">
            <th scope="col" className="px-4 py-3 font-medium">
              맵
            </th>
            <th scope="col" className="px-3 py-3 font-medium whitespace-nowrap">
              작성
            </th>
            <th scope="col" className="px-3 py-3 font-medium whitespace-nowrap">
              수정 <span aria-hidden>↓</span>
            </th>
            <th scope="col" className="w-px px-2 py-3">
              <span className="sr-only">작업</span>
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border/70">
          {mergeMeetingRows(maps, meetingOnly).map((x) => {
            if ("meeting" in x) return <MeetingOnlyRows key={x.meeting.id} rows={[x.meeting]} view="table" showProject={showProject} />;
            const m = x.map;
            return (
              <tr key={m.id} data-testid="map-table-row" className="transition-colors duration-150 hover:bg-accent/60">
                <td className="px-4 py-2">
                  <div className="flex min-w-0 items-center gap-3">
                    <MapGlyph seed={m.projectId} />
                    <div className="min-w-0">
                      <Link href={mapHref(m)} className="inline-flex min-h-11 max-w-full items-center truncate font-medium hover:underline">
                        <span className="truncate">{m.title}</span>
                      </Link>
                      <p className="-mt-1.5 flex items-center gap-1.5 text-sm text-muted-foreground">
                        {showProject && <span className="truncate">{m.projectName}</span>}
                        {m.sharedWithMe && (
                          <span className="inline-flex shrink-0 items-center gap-1">
                            <Users aria-hidden className="size-3.5" />
                            공유받음
                          </span>
                        )}
                        {m.tags.slice(0, 2).map((t) => (
                          <span key={t} className="hidden shrink-0 md:inline">
                            #{t}
                          </span>
                        ))}
                      </p>
                      {m.meeting && <MeetingBadge m={m.meeting} className="mb-1" />}
                    </div>
                  </div>
                </td>
                <td className="px-3 py-2 text-sm whitespace-nowrap text-muted-foreground tabular-nums">{formatDateTime(m.createdAt)}</td>
                <td className="px-3 py-2 text-sm whitespace-nowrap tabular-nums">{formatDateTime(m.updatedAt)}</td>
                <td className="px-2 py-1">
                  <MapActions key={String(m.isFavorite)} mapId={m.id} isFavorite={m.isFavorite} canDelete={canDeleteMap(m)}
                tags={m.tags}
                folderId={m.folderId}
                folders={canDeleteMap(m) ? (folders?.[m.projectId] ?? null) : null}
                canEditTags={m.access !== "viewer"} withMeeting={!!m.meeting} meetingStart={meetingStartFor(m, meeting)} className="justify-end" />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
