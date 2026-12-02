"use client";

import { useState } from "react";
import type { ReviewAction, ReviewItem } from "@/server/meetings/types";
import { cn } from "@/lib/utils";

/**
 * The final pass's transcript review: 🔴 이상한 점 (잘못 들은 듯한 단어, 앞뒤 모순, 확인할 숫자) and 🔵 고친 문장.
 * 수락 applies a fix to the transcript, 되돌리기 undoes it, 직접 수정 types the words yourself (🔵 and 🔴); 확인함 on a
 * flag only changes its state. Manage access only acts.
 */
export function ReviewList<D>({
  meetingId,
  items,
  canEdit,
  onDetail,
}: {
  meetingId: string;
  items: ReviewItem[];
  canEdit: boolean;
  /** The meeting detail the review route answers with. */
  onDetail: (d: D) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  if (!items.length) return null;

  async function act(item: ReviewItem, action: ReviewAction, text?: string) {
    setBusy(item.id);
    setError(null);
    try {
      const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/review/${encodeURIComponent(item.id)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(action === "edit" ? { action, text } : { action }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) setError((body as { message?: string } | null)?.message ?? "바꾸지 못했어요");
      else {
        setEditing(null);
        onDetail(body as D);
      }
    } catch {
      setError("네트워크 오류로 바꾸지 못했어요");
    } finally {
      setBusy(null);
    }
  }

  return (
    <section aria-labelledby="review-title" data-testid="review-list" className="rounded-tile border border-border bg-card shadow-card">
      <div className="flex h-12 items-center border-b border-border px-4">
        <h2 id="review-title" className="text-base">
          받아쓰기 검토 <span className="text-sm font-normal text-muted-foreground">{items.length}개</span>
        </h2>
      </div>
      {error && (
        <p role="alert" className="mx-4 mt-3 rounded-control bg-destructive-soft px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}
      <ul className="divide-y divide-border">
        {items.map((it) => (
          <li key={it.id} data-testid="review-item" className="flex flex-wrap items-start gap-3 px-4 py-3">
            <span aria-hidden className="pt-0.5">
              {it.kind === "flag" ? "🔴" : "🔵"}
            </span>
            <div className="min-w-0 flex-1 text-[0.9375rem] leading-relaxed">
              <p>
                <span className="sr-only">{it.kind === "flag" ? "확인할 곳" : "고친 문장"}: </span>
                <span className={cn(it.state === "accepted" && it.kind === "fix" && "text-muted-foreground line-through")}>{it.original}</span>
                {it.suggestion && (
                  <>
                    <span aria-hidden className="mx-1.5 text-muted-foreground">→</span>
                    <span className="font-semibold">{it.suggestion}</span>
                  </>
                )}
              </p>
              <p className="text-sm text-muted-foreground">
                {it.reason}
                {it.state === "accepted" && (it.kind === "flag" && !it.suggestion ? " · 확인함" : " · 수락함")}
                {it.state === "accepted" && it.edited && " · 직접 고침"}
                {it.state === "reverted" && " · 되돌림"}
              </p>
            </div>
            {canEdit && editing?.id === it.id && (
              <form
                className="flex w-full flex-wrap items-center gap-1.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (editing.text.trim()) void act(it, "edit", editing.text);
                }}
              >
                <input
                  autoFocus
                  aria-label="고칠 말"
                  value={editing.text}
                  maxLength={2000}
                  onChange={(e) => setEditing({ id: it.id, text: e.target.value })}
                  onKeyDown={(e) => e.key === "Escape" && setEditing(null)}
                  className="h-9 min-w-0 flex-1 rounded-control border border-input bg-background px-3 text-sm pointer-coarse:h-11"
                />
                <button
                  type="submit"
                  disabled={busy === it.id || !editing.text.trim()}
                  className="h-9 cursor-pointer rounded-control bg-primary-soft px-3 text-sm font-semibold text-primary-soft-foreground disabled:opacity-50 pointer-coarse:h-11"
                >
                  적용
                </button>
                <button
                  type="button"
                  onClick={() => setEditing(null)}
                  className="h-9 cursor-pointer rounded-control border border-input px-3 text-sm font-semibold hover:bg-accent pointer-coarse:h-11"
                >
                  취소
                </button>
              </form>
            )}
            {canEdit && editing?.id !== it.id && (
              <div className="flex shrink-0 gap-1.5">
                {it.state !== "accepted" && (
                  <button
                    type="button"
                    disabled={busy === it.id}
                    onClick={() => act(it, "accept")}
                    className="h-9 cursor-pointer rounded-control bg-primary-soft px-3 text-sm font-semibold text-primary-soft-foreground disabled:opacity-50 pointer-coarse:h-11"
                  >
                    {it.kind === "flag" && !it.suggestion ? "확인함" : "수락"}
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy === it.id}
                  onClick={() => setEditing({ id: it.id, text: it.suggestion ?? "" })}
                  className="h-9 cursor-pointer rounded-control border border-input px-3 text-sm font-semibold hover:bg-accent disabled:opacity-50 pointer-coarse:h-11"
                >
                  직접 수정
                </button>
                {it.state === "accepted" && it.suggestion && (
                  <button
                    type="button"
                    disabled={busy === it.id}
                    onClick={() => act(it, "revert")}
                    className="h-9 cursor-pointer rounded-control border border-input px-3 text-sm font-semibold hover:bg-accent disabled:opacity-50 pointer-coarse:h-11"
                  >
                    되돌리기
                  </button>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
