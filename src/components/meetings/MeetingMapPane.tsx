"use client";

import Link from "next/link";
import { Maximize2, Network } from "lucide-react";
import { MapEditor } from "@/components/mindmap/MapEditor";
import { mapPaneMessage, type MeetingStatus } from "@/lib/meetings/view";

/**
 * The meeting mind map beside the transcript: the normal editor (`embedded`), live through collab, so AI refreshes
 * arrive as Yjs updates and a person may edit at any time. The map follows the meeting's project: a project viewer
 * gets it read-only. Before the map exists the pane says when it will come.
 */
export function MeetingMapPane({
  mapId,
  title,
  projectName,
  projectId,
  source,
  status,
  readOnly,
  me,
  canModerate,
}: {
  mapId: string | null;
  title: string;
  projectName: string;
  projectId: string;
  source: "live" | "upload";
  status: MeetingStatus;
  readOnly: boolean;
  me: { id: string; nickname: string; username: string };
  canModerate: boolean;
}) {
  return (
    <section
      aria-label="회의 맵"
      data-testid="meeting-map-pane"
      className="flex h-[calc(100dvh-9rem)] min-h-[26rem] flex-col overflow-hidden rounded-tile border border-border bg-card shadow-card lg:sticky lg:top-[5rem]"
    >
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
        <h2 className="min-w-0 flex-1 truncate text-base">회의 맵</h2>
        {mapId && (
          <Link href={`/maps/${mapId}`} className="inline-flex h-11 items-center gap-1.5 rounded-control px-2 text-sm font-semibold text-primary hover:bg-accent">
            <Maximize2 aria-hidden className="size-4" />
            맵 크게 보기
          </Link>
        )}
      </div>
      <div className="relative min-h-0 flex-1">
        {mapId ? (
          <div className="absolute inset-0">
          <MapEditor
            key={mapId}
            embedded
            mapId={mapId}
            title={title}
            projectName={projectName}
            backHref={`/projects/${projectId}`}
            initialReadOnly={readOnly}
            me={me}
            canModerate={canModerate}
          />
          </div>
        ) : (
          <div data-testid="map-pane-empty" className="grid h-full place-items-center px-6 text-center">
            <div>
              <span aria-hidden className="mx-auto grid size-12 place-items-center rounded-full bg-primary-soft text-primary-soft-foreground">
                <Network className="size-6" />
              </span>
              <p className="mt-3 text-sm text-muted-foreground">{mapPaneMessage(source, status)}</p>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
