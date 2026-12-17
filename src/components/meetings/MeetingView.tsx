"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { FileText, RefreshCw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { MeetingEvent } from "@/server/meetings/events";
import type { StoredFileDto } from "@/server/storage/files";
import type { CompletionState, MaterialDto, MeetingReport, ReviewItem, ScheduleCandidate, TermReviewDto } from "@/server/meetings/types";
import {
  applyTranscriptEvent,
  canRequestTranscription,
  mergeStatus,
  type LiveStatus,
  type MeetingStatus,
  type SegmentDto,
  type Transcript,
} from "@/lib/meetings/view";
import { StatusBadge } from "./StatusBadge";
import { CompletionBanner } from "./CompletionBanner";
import { LiveTranscript } from "./LiveTranscript";
import { MaterialsPanel } from "./MaterialsPanel";
import { ReportPanel } from "./ReportPanel";
import { ReviewList } from "./ReviewList";
import { ScheduleReview } from "./ScheduleReview";
import { SpeakerNamer } from "./SpeakerNamer";
import { UploadPanel } from "./UploadPanel";
import type { UploadLimits } from "@/lib/meetings/limits";
import { MeetingRecorderPanel } from "./RecordBar";
import { MeetingMapPane } from "./MeetingMapPane";

/** GET /api/meetings/[id] as JSON (dates are strings). */
export type MeetingDetailDto = {
  meeting: {
    id: string;
    projectId: string;
    title: string;
    source: "live" | "upload";
    status: MeetingStatus;
    progress: number;
    error: string | null;
    limitSec: number;
    mapId: string | null;
    mapMode: "auto" | "manual";
    /** Started on an existing map (음성회의로 전환): deleting the meeting leaves the map. */
    mapAdopted?: boolean;
    sttLiveAvailable: boolean;
    speakerMap: Record<string, string>;
    createdAt: string;
  };
  attendees: { id: string; name: string; userId: string | null }[];
  access: "manage" | "view";
  report: {
    interim: MeetingReport | null;
    final: MeetingReport | null;
    review: ReviewItem[];
    schedules: ScheduleCandidate[];
    termReview: TermReviewDto[];
    /** The last map completion (맵 완성): the banner. */
    completion: CompletionState | null;
  } | null;
  segments: SegmentDto[];
  canAddSchedule: boolean;
  /** The meeting map was linked once and is now deleted or purged: 직접 정리로 바꾸기 is not offered. */
  mapGone: boolean;
  /** Uploaded materials (자료), without their text. */
  materials: MaterialDto[];
  /** Minutes saved to the project storage, newest first. */
  minutes: StoredFileDto[];
  /** 「녹음 받기」 is offered: the assembled recording exists. */
  hasRecording: boolean;
  /** Google Drive is set up on this server (「내 드라이브에서 / 내 드라이브에 저장」). */
  storageEnabled: boolean;
  /** Materials were added or removed since the last final report. */
  materialsChanged: boolean;
  /** Final report attempts left (0: 「자료로 다시 정리」 and 다시 시도 are not offered). */
  attemptsLeft: number;
};

const ATTEMPTS_USED = "보고서를 다시 만들 수 있는 횟수를 모두 썼어요";

function useWide(query = "(min-width: 1024px)"): boolean {
  const [wide, setWide] = useState(true);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setWide(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [query]);
  return wide;
}

/**
 * /meetings/[id]: status, recording or upload, the live transcript, the AI report, review and speaker names on the
 * left; the meeting mind map on the right (desktop and tablet-landscape). Narrower screens get the tabs 「받아쓰기」 /
 * 「맵」. Live updates come from the meeting's SSE stream; on `done` the detail is read again (the final report and
 * transcript have no event of their own).
 */
export function MeetingView({
  initial,
  initialStatus,
  projectName,
  me,
  canModerate,
  trashable,
  uploadLimits,
}: {
  initial: MeetingDetailDto;
  uploadLimits: UploadLimits;
  initialStatus: LiveStatus;
  projectName: string;
  me: { id: string; nickname: string; username: string };
  canModerate: boolean;
  /** 지우기 sends the meeting to the trash with its map; else it is removed for good. */
  trashable: boolean;
}) {
  const id = initial.meeting.id;
  const [detail, setDetail] = useState(initial);
  const [live, setLive] = useState<LiveStatus>(initialStatus);
  const [transcript, setTranscript] = useState<Transcript>({ segments: initial.segments, partial: null });
  const [interim, setInterim] = useState<MeetingReport | null>(initial.report?.interim ?? null);
  const [sttUp, setSttUp] = useState<boolean | null>(null);
  const [tab, setTab] = useState<"transcript" | "map">("transcript");
  const [requestError, setRequestError] = useState<string | null>(null);
  const [namesSaved, setNamesSaved] = useState(false);
  const wide = useWide();
  const router = useRouter();
  const manage = detail.access === "manage";
  const m = detail.meeting;

  const applyDetail = useCallback((d: MeetingDetailDto) => {
    setDetail(d);
    setTranscript({ segments: d.segments, partial: null });
    setInterim(d.report?.interim ?? null);
    setLive((s) => ({ ...s, mapId: s.mapId ?? d.meeting.mapId }));
  }, []);

  const refetch = useCallback(async (): Promise<MeetingDetailDto | null> => {
    const res = await fetch(`/api/meetings/${encodeURIComponent(id)}`, { cache: "no-store" });
    if (!res.ok) return null;
    const d = (await res.json()) as MeetingDetailDto;
    applyDetail(d);
    return d;
  }, [id, applyDetail]);

  // live updates; a status event is merged (never replaces), `done` reads the detail again
  const lastStatus = useRef<MeetingStatus>(initialStatus.status);
  useEffect(() => {
    const es = new EventSource(`/api/meetings/${encodeURIComponent(id)}/events`);
    es.onmessage = (msg) => {
      let e: MeetingEvent;
      try {
        e = JSON.parse(msg.data) as MeetingEvent;
      } catch {
        return;
      }
      if (e.type === "gone") {
        es.close(); // access lost: stop reconnecting
      } else if (e.type === "status") {
        setLive((s) => mergeStatus(s, e));
        const was = lastStatus.current;
        lastStatus.current = e.status;
        if (e.status !== was && (e.status === "done" || e.status === "failed" || was === "recording")) void refetch();
      } else if (e.type === "interim") {
        setInterim(e.report);
      } else if (e.type === "completion") {
        setDetail((d) => (d.report ? { ...d, report: { ...d.report, completion: e.completion } } : d));
      } else if (e.type === "mapMode") {
        setDetail((d) => ({ ...d, meeting: { ...d.meeting, mapMode: e.mapMode } }));
      } else if (e.type === "partial" || e.type === "final") {
        setTranscript((t) => applyTranscriptEvent(t, e));
      }
    };
    return () => es.close();
  }, [id, refetch]);

  // asks whether the STT PC is up (「받아쓰기 요청」 on done / failed / queued) and, for a live meeting that is ready
  // or recording, has the server warm the STT model (the server decides); other states never ask. A refused answer
  // (429) keeps the last value.
  const asksStt =
    manage && ["ready", "recording", "queued", "done", "failed"].includes(live.status);
  useEffect(() => {
    if (!asksStt) return;
    let alive = true;
    fetch("/api/meetings/warm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ meetingId: id }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((b: { sttUp?: boolean } | null) => {
        if (alive && typeof b?.sttUp === "boolean") setSttUp(b.sttUp);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [asksStt, id, live.status]);


  async function requestTranscription() {
    // R1: a re-STT replaces the text, so what was accepted or typed by hand may be lost
    const edited = detail.report?.review.some((r) => r.state === "accepted" && r.suggestion) || detail.report?.termReview.some((t) => t.state === "accepted");
    if (edited && !window.confirm("다시 받아쓰면 고친 내용 일부가 사라질 수 있어요. 계속할까요?")) return;
    setRequestError(null);
    const res = await fetch(`/api/meetings/${encodeURIComponent(id)}/transcribe`, { method: "POST" }).catch(() => null);
    if (!res?.ok) {
      const b = (await res?.json().catch(() => null)) as { message?: string } | null;
      setRequestError(b?.message ?? "받아쓰기를 요청하지 못했어요");
    }
  }

  /** 지우기: with a live map the user may delete, both go to the trash; otherwise gone for good. Then the project page. */
  async function remove() {
    const ask = m.mapAdopted
      ? "회의를 지울까요? 맵은 그대로 남아요. 녹음과 기록은 바로 지워지고 되돌릴 수 없어요."
      : trashable
      ? "회의를 지울까요? 회의 맵과 함께 휴지통으로 가요."
      : "회의를 지울까요? 휴지통으로 가지 않고 녹음과 기록이 바로 지워져요. 되돌릴 수 없어요.";
    if (!window.confirm(ask)) return;
    setRequestError(null);
    const res = await fetch(`/api/meetings/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => null);
    if (!res?.ok) {
      const b = (await res?.json().catch(() => null)) as { message?: string } | null;
      setRequestError(b?.message ?? "회의를 지우지 못했어요");
      return;
    }
    router.push(`/projects/${m.projectId}`);
    router.refresh();
  }

  /** 「자료로 다시 정리」 (scope all) or 맵 정리 다시 시도 (scope map); the answer's message on failure, else null. */
  async function reorganize(scope: "all" | "map"): Promise<string | null> {
    const res = await fetch(`/api/meetings/${encodeURIComponent(id)}/reorganize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scope }),
    }).catch(() => null);
    if (res?.ok) return null;
    const b = (await res?.json().catch(() => null)) as { message?: string } | null;
    return b?.message ?? "다시 정리를 요청하지 못했어요";
  }

  async function reorganizeAll() {
    setRequestError(null);
    const message = await reorganize("all");
    if (message) setRequestError(message);
  }

  const hasFinal = !!detail.report?.final || transcript.segments.some((g) => g.kind === "final");
  const isDone = live.status === "done";
  const recordingHere = m.source === "live" && manage;
  // stays up after this page's upload, so 「업로드 완료」 is still seen when the fast fake pass is already done
  const uploadable = m.source === "upload" && manage && (live.status === "ready" || live.status === "uploading");
  const [uploadShown, setUploadShown] = useState(uploadable);
  if (uploadable && !uploadShown) setUploadShown(true); // adjusting state while rendering (no effect)
  const showUpload = uploadable || uploadShown;
  const left = (
    <div className="min-w-0 space-y-4">
      <LiveTranscript
        transcript={transcript}
        speakerMap={m.speakerMap}
        attendees={detail.attendees}
        live={live.status === "recording"}
      />
      <MaterialsPanel
        meetingId={id}
        materials={detail.materials}
        canEdit={manage}
        storageEnabled={detail.storageEnabled}
        onChange={(materials) => {
          setDetail((d) => ({ ...d, materials }));
          // 「자료로 다시 정리」 shows once the materials differ from the last final report's (materialsChanged)
          if (live.status === "done") void refetch();
        }}
      />
      <ReportPanel
        meetingId={m.id}
        interim={interim}
        final={detail.report?.final ?? null}
        minutes={detail.minutes}
        canSave={manage}
        hasRecording={detail.hasRecording}
        storageEnabled={detail.storageEnabled}
        onMinutes={(minutes) => setDetail((d) => ({ ...d, minutes }))}
      />
      {isDone && hasFinal && (
        <SpeakerNamer<MeetingDetailDto>
          // picks reset when the names change elsewhere or a re-run brings new final segments
          key={`${JSON.stringify(m.speakerMap)}:${transcript.segments.find((g) => g.kind === "final")?.id ?? ""}`}
          meetingId={id}
          segments={transcript.segments}
          attendees={detail.attendees}
          speakerMap={m.speakerMap}
          canEdit={manage}
          onDetail={(d) => {
            applyDetail(d);
            setNamesSaved(true);
          }}
          saved={namesSaved}
          onEdit={() => setNamesSaved(false)}
        />
      )}
      {detail.report && (detail.report.review.length > 0 || detail.report.termReview.length > 0) && (
        <ReviewList<MeetingDetailDto>
          meetingId={id}
          items={detail.report.review}
          terms={detail.report.termReview}
          canEdit={manage}
          onDetail={applyDetail}
        />
      )}
      {detail.report?.schedules && detail.report.schedules.length > 0 && (
        <ScheduleReview<MeetingDetailDto>
          meetingId={id}
          meetingTitle={m.title}
          items={detail.report.schedules}
          canEdit={manage}
          canAdd={detail.canAddSchedule}
          onDetail={applyDetail}
        />
      )}
    </div>
  );
  const map = (
    <MeetingMapPane
      mapId={live.mapId ?? m.mapId}
      title={m.title}
      projectName={projectName}
      projectId={m.projectId}
      meetingId={m.id}
      source={m.source}
      status={live.status}
      mapMode={m.mapMode}
      mapGone={detail.mapGone}
      manage={manage}
      onManual={() => setDetail((d) => ({ ...d, meeting: { ...d.meeting, mapMode: "manual" } }))}
      readOnly={!manage}
      me={me}
      canModerate={canModerate}
    />
  );

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-muted-foreground">
            <Link href={`/projects/${m.projectId}`} className="inline-flex min-h-11 items-center hover:underline">
              {projectName}
            </Link>
          </p>
          <h1 className="truncate text-[1.75rem]">{m.title}</h1>
          {detail.attendees.length > 0 && (
            <p className="mt-0.5 truncate text-sm text-muted-foreground">참석자 {detail.attendees.map((a) => a.name).join(", ")}</p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge status={live.status} progress={live.progress} error={live.error} source={m.source} hasFinal={hasFinal} />
          {!manage && <span className="text-xs text-muted-foreground">보기 전용</span>}
          {manage && canRequestTranscription(live.status, sttUp, live.error) && (
            <Button variant="outline" onClick={() => void requestTranscription()}>
              <RefreshCw aria-hidden />
              받아쓰기 요청
            </Button>
          )}
          {manage && live.status === "done" && detail.materialsChanged && detail.attemptsLeft > 0 && (
            <Button variant="outline" onClick={() => void reorganizeAll()}>
              <FileText aria-hidden />
              자료로 다시 정리
            </Button>
          )}
          {manage && live.status === "done" && detail.materialsChanged && detail.attemptsLeft <= 0 && (
            <span data-testid="reorganize-limit" className="text-xs text-muted-foreground">
              {ATTEMPTS_USED}
            </span>
          )}
          {manage && live.status !== "recording" && (
            <Button variant="outline" onClick={() => void remove()}>
              <Trash2 aria-hidden />
              지우기
            </Button>
          )}
        </div>
      </header>

      {(live.note || (live.error && live.status !== "queued") || requestError) && (
        <div className="space-y-1">
          {live.note && (
            <p role="status" data-testid="status-note" className="rounded-control bg-muted px-3 py-2 text-sm">
              {live.note}
            </p>
          )}
          {live.error && live.status !== "queued" && (
            <p role="alert" data-testid="status-error" className="rounded-control bg-destructive-soft px-3 py-2 text-sm text-destructive">
              {live.error}
            </p>
          )}
          {requestError && (
            <p role="alert" className="rounded-control bg-destructive-soft px-3 py-2 text-sm text-destructive">
              {requestError}
            </p>
          )}
        </div>
      )}

      {detail.report?.completion && (
        <CompletionBanner
          // a new completion (다시 정리) starts with a fresh banner
          key={detail.report.completion.at}
          completion={detail.report.completion}
          // 되돌리기 and 다시 시도 only while nothing else runs on the meeting
          canEdit={manage && live.status === "done"}
          onRetry={() => reorganize("map")}
          retryLimitText={detail.attemptsLeft > 0 ? null : ATTEMPTS_USED}
          onUndone={async (versionId) => {
            await fetch(`/api/meetings/${encodeURIComponent(id)}/completion`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ undone: versionId }),
            });
          }}
        />
      )}

      {recordingHere && (
        <MeetingRecorderPanel meetingId={id} live={live} limitSec={m.limitSec} />
      )}
      {showUpload && (
        <UploadPanel
          meetingId={id}
          limits={uploadLimits}
          status={live.status}
          onUploaded={() => setLive((s) => (s.status === "ready" || s.status === "uploading" ? { ...s, status: "queued", progress: 0 } : s))}
          readStatus={async () => (await refetch())?.meeting.status ?? null}
        />
      )}

      {!wide && (
        <div role="tablist" aria-label="회의 화면" className="inline-flex rounded-control border border-input bg-card p-0.5">
          {(["transcript", "map"] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              onClick={() => setTab(t)}
              className={cn(
                "inline-flex h-11 min-w-24 cursor-pointer items-center justify-center rounded-[calc(var(--control-radius)-2px)] px-3 text-sm font-semibold",
                tab === t ? "bg-primary-soft text-primary-soft-foreground" : "text-muted-foreground hover:bg-accent",
              )}
            >
              {t === "transcript" ? "받아쓰기" : "맵"}
            </button>
          ))}
        </div>
      )}

      {wide ? (
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] items-start gap-4">
          {left}
          {map}
        </div>
      ) : tab === "transcript" ? (
        left
      ) : (
        map
      )}
    </div>
  );
}
