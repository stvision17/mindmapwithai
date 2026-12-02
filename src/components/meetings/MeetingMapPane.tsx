"use client";

import { useState } from "react";
import Link from "next/link";
import { Maximize2, Network } from "lucide-react";
import { MapEditor } from "@/components/mindmap/MapEditor";
import { mapPaneMessage, type MeetingStatus } from "@/lib/meetings/view";
import type { MeetingDetailDto } from "./MeetingView";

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
  meetingId,
  source,
  status,
  mapMode,
  mapGone,
  manage,
  onDetail,
  readOnly,
  me,
  canModerate,
}: {
  mapId: string | null;
  title: string;
  projectName: string;
  projectId: string;
  meetingId: string;
  source: "live" | "upload";
  status: MeetingStatus;
  mapMode: "auto" | "manual";
  mapGone: boolean;
  manage: boolean;
  /** Receives the meeting detail the switch answers with. */
  onDetail: (d: MeetingDetailDto) => void;
  readOnly: boolean;
  me: { id: string; nickname: string; username: string };
  canModerate: boolean;
}) {
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canSwitch = manage && source === "live" && mapMode === "auto" && status === "recording";

  async function switchToManual() {
    if (!window.confirm("직접 정리로 바꾸면 AI가 회의 중에 맵을 고치지 않아요. 되돌릴 수 없어요. 바꿀까요?")) return;
    setSwitching(true);
    setError(null);
    try {
      const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/map-mode`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mapMode: "manual" }),
      });
      const body = (await res.json().catch(() => null)) as (MeetingDetailDto & { message?: string }) | null;
      if (!res.ok || !body?.meeting) setError(body?.message ?? "직접 정리로 바꾸지 못했어요");
      else onDetail(body);
    } catch {
      setError("네트워크 오류로 바꾸지 못했어요");
    } finally {
      setSwitching(false);
    }
  }

  return (
    <section
      aria-label="회의 맵"
      data-testid="meeting-map-pane"
      className="flex h-[calc(100dvh-9rem)] min-h-[26rem] flex-col overflow-hidden rounded-tile border border-border bg-card shadow-card lg:sticky lg:top-[5rem]"
    >
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
        <h2 className="min-w-0 flex-1 truncate text-base">회의 맵</h2>
        {mapMode === "manual" && source === "live" && (
          <span data-testid="map-mode-manual" className="shrink-0 rounded-full bg-muted px-2.5 py-1 text-xs font-semibold text-muted-foreground">
            직접 정리 중
          </span>
        )}
        {canSwitch && (
          <button
            type="button"
            data-testid="map-mode-switch"
            disabled={switching || mapGone}
            title={mapGone ? "회의 맵이 지워져서 바꿀 수 없어요" : undefined}
            onClick={() => void switchToManual()}
            className="inline-flex h-11 shrink-0 cursor-pointer items-center rounded-control px-2 text-sm font-semibold text-primary hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            직접 정리로 바꾸기
          </button>
        )}
        {mapId && (
          <Link href={`/maps/${mapId}`} className="inline-flex h-11 items-center gap-1.5 rounded-control px-2 text-sm font-semibold text-primary hover:bg-accent">
            <Maximize2 aria-hidden className="size-4" />
            맵 크게 보기
          </Link>
        )}
      </div>
      {canSwitch && mapGone && <p className="border-b border-border px-4 py-1.5 text-xs text-muted-foreground">회의 맵이 지워져서 바꿀 수 없어요</p>}
      {error && (
        <p role="alert" className="border-b border-border bg-destructive-soft px-4 py-1.5 text-xs text-destructive">
          {error}
        </p>
      )}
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
