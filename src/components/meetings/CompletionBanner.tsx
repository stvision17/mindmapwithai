"use client";

import { useState } from "react";
import type { CompletionState } from "@/server/meetings/types";

const SECONDARY =
  "h-9 cursor-pointer rounded-control border border-input bg-card px-3 text-sm font-semibold hover:bg-accent disabled:opacity-50 pointer-coarse:h-11";

export const UNDO_CONFIRM = "맵 완성 뒤에 고친 내용도 함께 사라져요. 맵 완성 전으로 되돌릴까요?";

/**
 * The map completion (맵 완성) banner on the meeting page. `done` with a saved version: 「맵을 정리했어요: 카테고리 n ·
 * 이동 n · 통합 n · 되돌리기」 (「이름 n」, 「순서 n」 added when not 0); 되돌리기 (manage only) asks first, then restores
 * the 「맵 완성 전 (자동 저장)」 version through the version restore route (a failure shows that route's message) and
 * records it (`onUndone`), so a reload shows 「맵 완성 전으로 되돌렸어요」 and no 되돌리기. `failed`: 「맵 정리 실패 ·
 * 다시 시도」, where 다시 시도 (manage only) asks for the map completion again (`onRetry`). Nothing for a completion
 * that changed nothing or was skipped.
 */
export function completionText(c: { categories: number; moved: number; merged: number; renamed: number; reordered?: number }): string {
  const parts = [`카테고리 ${c.categories}`, `이동 ${c.moved}`, `통합 ${c.merged}`];
  if (c.renamed) parts.push(`이름 ${c.renamed}`);
  if (c.reordered) parts.push(`순서 ${c.reordered}`);
  return `맵을 정리했어요: ${parts.join(" · ")}`;
}

export function CompletionBanner({
  completion,
  canEdit,
  onRetry,
  onUndone,
  retryLimitText = null,
}: {
  completion: CompletionState | null;
  canEdit: boolean;
  /** 다시 시도: POST the reorganize route with scope `map`; resolves to an error message, or null. */
  onRetry: () => Promise<string | null>;
  /** After a successful restore: records 되돌리기 on the server (its failure only leaves 되돌리기 offered after a reload). */
  onUndone: (versionId: string) => Promise<void>;
  /** Set when the attempt bound is reached: shown instead of 다시 시도. */
  retryLimitText?: string | null;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [undone, setUndone] = useState<string | null>(null);
  if (!completion || (completion.state !== "done" && completion.state !== "failed")) return null;
  if (completion.state === "done" && !completion.versionId) return null;
  const isUndone = completion.state === "done" && (!!completion.undone || undone === completion.versionId);

  async function undo(versionId: string) {
    if (!window.confirm(UNDO_CONFIRM)) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/versions/${encodeURIComponent(versionId)}/restore`, { method: "POST" });
      const body = (await res.json().catch(() => null)) as { message?: string } | null;
      if (!res.ok) setError(body?.message ?? "되돌리지 못했어요");
      else {
        setUndone(versionId);
        await onUndone(versionId).catch(() => undefined);
      }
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
            {isUndone ? "맵 완성 전으로 되돌렸어요" : completionText(completion)}
          </span>
          {canEdit && !isUndone && (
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
          {canEdit && retryLimitText && (
            <>
              <span aria-hidden>·</span>
              <span className="text-muted-foreground">{retryLimitText}</span>
            </>
          )}
          {canEdit && !retryLimitText && (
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
