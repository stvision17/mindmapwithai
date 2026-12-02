"use client";

import { useState } from "react";
import type { CompletionState } from "@/server/meetings/types";

const SECONDARY =
  "h-9 cursor-pointer rounded-control border border-input bg-card px-3 text-sm font-semibold hover:bg-accent disabled:opacity-50 pointer-coarse:h-11";

export const UNDO_CONFIRM = "맵 완성 뒤에 고친 내용도 함께 사라져요. 맵 완성 전으로 되돌릴까요?";

/**
 * The map completion (맵 완성) banner on the meeting page. `done` with a saved version: 「맵을 정리했어요: 카테고리 n ·
 * 이동 n · 통합 n · 되돌리기」; 되돌리기 (manage only) asks first, then restores the 「맵 완성 전 (자동 저장)」 version
 * through the version restore route (a failure shows that route's message). `failed`: 「맵 정리 실패 · 다시 시도」,
 * where 다시 시도 (manage only) asks for the map completion again (`onRetry`). Nothing for a completion that changed
 * nothing.
 */
export function CompletionBanner({
  completion,
  canEdit,
  onRetry,
}: {
  completion: CompletionState | null;
  canEdit: boolean;
  /** 다시 시도: POST the reorganize route with scope `map`; resolves to an error message, or null. */
  onRetry: () => Promise<string | null>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [undone, setUndone] = useState<string | null>(null);
  if (!completion) return null;
  if (completion.state === "done" && !completion.versionId) return null;

  async function undo(versionId: string) {
    if (!window.confirm(UNDO_CONFIRM)) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/versions/${encodeURIComponent(versionId)}/restore`, { method: "POST" });
      const body = (await res.json().catch(() => null)) as { message?: string } | null;
      if (!res.ok) setError(body?.message ?? "되돌리지 못했어요");
      else setUndone(versionId);
    } catch {
      setError("네트워크 오류로 되돌리지 못했어요");
    } finally {
      setBusy(false);
    }
  }

  async function retry() {
    setBusy(true);
    setError(null);
    try {
      const message = await onRetry();
      if (message) setError(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-testid="completion-banner" className="space-y-1">
      {completion.state === "done" ? (
        <p role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-control bg-primary-soft px-3 py-2 text-sm text-primary-soft-foreground">
          <span data-testid="completion-text">
            {undone === completion.versionId
              ? "맵 완성 전으로 되돌렸어요"
              : `맵을 정리했어요: 카테고리 ${completion.categories} · 이동 ${completion.moved} · 통합 ${completion.merged}`}
          </span>
          {canEdit && undone !== completion.versionId && (
            <>
              <span aria-hidden>·</span>
              <button type="button" disabled={busy} onClick={() => void undo(completion.versionId!)} className={SECONDARY}>
                되돌리기
              </button>
            </>
          )}
        </p>
      ) : (
        <p role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-control bg-muted px-3 py-2 text-sm">
          <span data-testid="completion-text">맵 정리 실패</span>
          {canEdit && (
            <>
              <span aria-hidden>·</span>
              <button type="button" disabled={busy} onClick={() => void retry()} className={SECONDARY}>
                다시 시도
              </button>
            </>
          )}
        </p>
      )}
      {error && (
        <p role="alert" className="rounded-control bg-destructive-soft px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
