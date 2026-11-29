"use client";

import { useRef, useState } from "react";
import { FileAudio, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { UploadError, uploadRecording, type UploadProgress } from "@/lib/meetings/uploader";
import { uploadLanded, type MeetingStatus } from "@/lib/meetings/view";
import { uploadLimitHint, type UploadLimits } from "@/lib/meetings/limits";

const ACCEPT = ".mp3,.m4a,.wav,.webm,.ogg,.flac,.mp4,.mov,audio/*,video/mp4,video/quicktime";

/**
 * 녹음 파일 올리기 (spec §7.10): 5 MB parts with progress, resumable (choose the same file again after an
 * interruption). When the `complete` answer is lost (network, or CONFLICT from a second try), the meeting status is
 * read again: a meeting that already moved to the queue counts as uploaded.
 */
export function UploadPanel({
  meetingId,
  status,
  onUploaded,
  readStatus,
  limits,
}: {
  meetingId: string;
  /** meeting.uploadMaxMinutes / meeting.uploadMaxBytes, shown in the hint (the server enforces them). */
  limits: UploadLimits;
  status: MeetingStatus;
  onUploaded: () => void;
  /** GET /api/meetings/[id] → the current status. */
  readStatus: () => Promise<MeetingStatus | null>;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [phase, setPhase] = useState<"idle" | "sending" | "converting" | "done">("idle");
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);

  async function start(f: File) {
    setError(null);
    setPhase("sending");
    setProgress({ sentBytes: 0, totalBytes: f.size, part: 0, parts: Math.max(1, Math.ceil(f.size / (5 * 1024 * 1024))) });
    const ac = new AbortController();
    abort.current = ac;
    try {
      await uploadRecording(meetingId, f, {
        signal: ac.signal,
        onProgress: (p) => {
          setProgress(p);
          if (p.part === p.parts) setPhase("converting");
        },
      });
      setPhase("done");
      onUploaded();
    } catch (e) {
      const code = e instanceof UploadError ? e.code : "NETWORK";
      if (code !== "ABORTED") {
        // the complete step may have landed even though its answer did not
        const now = await readStatus().catch(() => null);
        if (now && uploadLanded(now)) {
          setPhase("done");
          onUploaded();
          return;
        }
      }
      setPhase("idle");
      setError(e instanceof Error ? e.message : "업로드하지 못했어요");
    } finally {
      abort.current = null;
    }
  }

  const pct = progress && progress.totalBytes ? Math.round((progress.sentBytes / progress.totalBytes) * 100) : 0;

  return (
    <section aria-labelledby="upload-title" data-testid="upload-panel" className="rounded-tile border border-border bg-card p-4 shadow-card">
      <h2 id="upload-title" className="text-base">
        녹음 파일 올리기
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">mp3, m4a, wav, webm, ogg, flac, mp4, mov · {uploadLimitHint(limits.maxMinutes, limits.maxBytes)}</p>
      {status === "uploading" && phase === "idle" && (
        <p data-testid="upload-resume" className="mt-3 rounded-control bg-primary-soft px-3 py-2 text-sm text-primary-soft-foreground">
          올리다 멈춘 파일이 있어요. 같은 파일을 다시 고르면 멈춘 곳부터 이어서 올려요.
        </p>
      )}
      <input
        ref={input}
        type="file"
        accept={ACCEPT}
        aria-label="녹음 파일"
        className="sr-only"
        onChange={(e) => {
          const f = e.target.files?.[0] ?? null;
          setFile(f);
          setError(null);
          e.target.value = "";
          if (f) void start(f);
        }}
      />
      {phase === "idle" && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button onClick={() => input.current?.click()}>
            <Upload aria-hidden />
            {file ? "다른 파일 고르기" : "파일 고르기"}
          </Button>
          {file && error && (
            <Button variant="outline" onClick={() => void start(file)}>
              다시 시도
            </Button>
          )}
        </div>
      )}
      {(phase === "sending" || phase === "converting") && progress && (
        <div className="mt-3 space-y-2">
          <p className="flex items-center gap-2 text-sm">
            <FileAudio aria-hidden className="size-4 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate">{file?.name}</span>
            <span className="tabular-nums">{phase === "converting" ? "변환 중…" : `${pct}%`}</span>
          </p>
          <div
            role="progressbar"
            aria-label="업로드 진행"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
            className="h-2 overflow-hidden rounded-full bg-muted"
          >
            <div className="h-full bg-primary transition-[width] duration-300" style={{ width: `${pct}%` }} />
          </div>
          {phase === "sending" && (
            <Button variant="ghost" size="sm" onClick={() => abort.current?.abort()}>
              멈추기
            </Button>
          )}
        </div>
      )}
      {phase === "done" && (
        <p role="status" data-testid="upload-done" className="mt-3 text-sm font-semibold">
          업로드 완료 — 받아쓰기 대기열에 넣었어요
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 rounded-control bg-destructive-soft px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
