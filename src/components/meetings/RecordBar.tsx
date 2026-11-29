"use client";

import { useEffect, useRef, useState } from "react";
import { CircleStop, Mic, Send, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useMeetingRecorder } from "@/lib/meetings/useMeetingRecorder";
import { DISCARD_CONFIRM, discardPending } from "@/lib/meetings/discard";
import { consumeAutostart } from "@/lib/meetings/autostart";
import { STT_LIVE_OFF_TEXT, mmss, mustGuardLeave, needsRecovery, type LiveStatus } from "@/lib/meetings/view";

const LEAVE_TEXT = "녹음을 보내는 중이에요. 이 페이지를 나가면 녹음이 멈추고, 보내지 못한 부분은 이 기기에 남아요. 나갈까요?";

/**
 * Recording for a manage-access live meeting: the big 「녹음 시작」, the bar while recording (red dot, elapsed /
 * limit, 「+10분 연장」 from the warn point, 「회의 종료」, unsent chunks), the recorder's hint / notice / warning,
 * recovery when the microphone was refused after the server started the meeting, the "보내지 못한 녹음" banner
 * (보내기 / 버리기) and a leave-page guard while audio is captured or still on this device.
 */
export function MeetingRecorderPanel({
  meetingId,
  live,
  limitSec,
}: {
  meetingId: string;
  live: LiveStatus;
  limitSec: number;
}) {
  const r = useMeetingRecorder(meetingId);
  const [actionError, setActionError] = useState<string | null>(null);
  const [extending, setExtending] = useState(false);
  const capturing = r.state === "recording" || r.state === "reconnecting";
  const active = capturing || r.state === "finishing";
  const ui = { state: r.state, pendingChunks: r.pendingChunks, error: r.error };
  const guard = mustGuardLeave(ui);
  // set right before a reload this page asks for itself (after 버리기): no leave prompt then
  const leaving = useRef(false);

  // the server's remaining time (SSE) wins over the local clock while online
  const { syncRemaining } = r;
  useEffect(() => {
    if (live.remainingSec !== undefined && capturing) syncRemaining(live.remainingSec);
  }, [live.remainingSec, capturing, syncRemaining]);

  // 「녹음 시작」 on the new-meeting page lands here with a one-shot sessionStorage marker (same document, so
  // the click still counts); a URL or a reload alone never starts the microphone
  const auto = useRef(false);
  const { start } = r;
  useEffect(() => {
    if (auto.current || live.status !== "ready") return;
    auto.current = true;
    if (consumeAutostart(meetingId)) void start();
  }, [live.status, start, meetingId]);

  // leave-page guard: closing / reloading the tab, and links inside the app
  useEffect(() => {
    if (!guard) return;
    const before = (e: BeforeUnloadEvent) => {
      if (leaving.current) return;
      e.preventDefault();
      e.returnValue = "";
    };
    const click = (e: MouseEvent) => {
      const a = (e.target as HTMLElement | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.target === "_blank" || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
      if (!confirm(LEAVE_TEXT)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("beforeunload", before);
    document.addEventListener("click", click, true);
    return () => {
      window.removeEventListener("beforeunload", before);
      document.removeEventListener("click", click, true);
    };
  }, [guard]);

  const otherDevice = live.status === "recording" && live.deviceConnected === true && !active;
  const recovery = needsRecovery(live.status, ui);
  const showPending = r.pendingChunks > 0 && !active && !otherDevice && r.state !== "finishing";

  async function extend() {
    setExtending(true);
    setActionError(null);
    try {
      await r.extend();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "연장하지 못했어요");
    } finally {
      setExtending(false);
    }
  }

  async function endAfterFailure() {
    setActionError(null);
    // finish() is a no-op once the recorder stopped: reconnect without capturing first, then finish
    await r.resend();
    await r.finish();
  }

  async function discard() {
    if (!confirm(DISCARD_CONFIRM)) return;
    const ok = await discardPending(meetingId).catch(() => false);
    if (!ok) return setActionError("다른 탭에서 이 회의 녹음을 보내는 중이라 지울 수 없어요");
    leaving.current = true;
    location.reload();
  }

  const remaining = r.remainingSec ?? live.remainingSec ?? null;
  const total = remaining !== null ? r.elapsedSec + remaining : limitSec;

  return (
    <div className="space-y-3">
      {live.status === "ready" && !active && (
        <div className="flex flex-col items-center gap-2 rounded-tile border border-border bg-card px-4 py-6 text-center shadow-card">
          <Button size="lg" onClick={() => void r.start()} className="h-14 px-8 text-lg" disabled={r.state === "finishing"}>
            <Mic aria-hidden className="size-5" />
            녹음 시작
          </Button>
          <p className="text-sm text-muted-foreground">회의는 {Math.round(limitSec / 60)}분까지예요. 녹음하는 동안 화면을 켜 두세요.</p>
        </div>
      )}

      {active && (
        <div
          data-testid="record-bar"
          className={cn(
            "sticky top-[4.5rem] z-20 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-tile border px-4 py-3 shadow-raised",
            r.warning ? "border-destructive bg-destructive-soft" : "border-border bg-popover",
          )}
        >
          <span className="inline-flex items-center gap-2 font-semibold text-destructive">
            <span aria-hidden className="size-3 animate-pulse rounded-full bg-destructive" />
            {r.state === "finishing" ? "보내는 중" : r.state === "reconnecting" ? "다시 연결하는 중" : "녹음 중"}
          </span>
          <span data-testid="record-elapsed" className="font-semibold tabular-nums">
            {mmss(r.elapsedSec * 1000)} / {mmss(total * 1000)}
          </span>
          {r.pendingChunks > 0 && (
            <span data-testid="record-pending" className="text-sm text-muted-foreground">
              보낼 녹음 {r.pendingChunks}초
            </span>
          )}
          <span className="ml-auto flex flex-wrap gap-2">
            {r.warning && capturing && (
              <Button variant="outline" onClick={extend} disabled={extending}>
                +10분 연장
              </Button>
            )}
            {capturing && (
              <Button variant="destructive" onClick={() => void r.finish()}>
                <CircleStop aria-hidden />
                회의 종료
              </Button>
            )}
          </span>
          {r.warning && remaining !== null && (
            <p className="w-full text-sm font-semibold text-destructive">{Math.ceil(remaining / 60)}분 뒤 녹음이 끝나요</p>
          )}
        </div>
      )}

      {(r.hint || r.notice || (active && !live.sttLive)) && (
        <div className="space-y-1 text-sm">
          {active && !live.sttLive && <p className="font-semibold text-destructive">{STT_LIVE_OFF_TEXT}</p>}
          {r.notice && (
            <p role="alert" data-testid="recorder-notice" className="rounded-control bg-destructive-soft px-3 py-2 text-destructive">
              {r.notice}
            </p>
          )}
          {r.hint && <p className="text-muted-foreground">{r.hint}</p>}
        </div>
      )}

      {otherDevice && (
        <p className="rounded-control bg-muted px-3 py-2 text-sm text-muted-foreground">다른 기기(또는 탭)에서 녹음 중이에요</p>
      )}
      {live.status === "recording" && live.deviceConnected === false && !active && !recovery && (
        <div className="flex flex-wrap items-center gap-2 rounded-tile border border-border bg-card px-4 py-3 shadow-card">
          <p className="min-w-0 flex-1 text-sm">녹음 기기 연결이 끊겼어요. 이 기기에서 이어서 녹음하거나 회의를 끝낼 수 있어요.</p>
          <Button onClick={() => void r.start()}>
            <Mic aria-hidden />
            이어서 녹음
          </Button>
          <Button variant="outline" onClick={() => void r.finish()}>
            회의 종료
          </Button>
        </div>
      )}

      {recovery && (
        <div role="alert" data-testid="record-recovery" className="space-y-2 rounded-tile border border-destructive bg-destructive-soft px-4 py-3">
          <p className="text-sm font-semibold text-destructive">{r.error}</p>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void r.start()}>다시 시도</Button>
            <Button variant="outline" onClick={() => void endAfterFailure()}>
              회의 종료
            </Button>
          </div>
        </div>
      )}
      {!recovery && r.error && !active && (
        <p role="alert" className="rounded-control bg-destructive-soft px-3 py-2 text-sm text-destructive">
          {r.error}
        </p>
      )}

      {showPending && (
        <div data-testid="pending-banner" className="flex flex-wrap items-center gap-2 rounded-tile border border-border bg-card px-4 py-3 shadow-card">
          <p className="min-w-0 flex-1 text-sm">
            <b className="font-semibold">보내지 못한 녹음이 있어요</b> · {r.pendingChunks}초 분량이 이 기기에 남아 있어요
          </p>
          <Button onClick={() => void r.resend()}>
            <Send aria-hidden />
            보내기
          </Button>
          <Button variant="ghost" onClick={() => void discard()}>
            <Trash2 aria-hidden />
            버리기
          </Button>
        </div>
      )}
      {actionError && (
        <p role="alert" className="rounded-control bg-destructive-soft px-3 py-2 text-sm text-destructive">
          {actionError}
        </p>
      )}
    </div>
  );
}
