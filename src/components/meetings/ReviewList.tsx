"use client";

import { useState } from "react";
import type { ReviewAction, ReviewItem, TermAction, TermReviewDto } from "@/server/meetings/types";
import { cn } from "@/lib/utils";

const PRIMARY =
  "h-9 cursor-pointer rounded-control bg-primary-soft px-3 text-sm font-semibold text-primary-soft-foreground disabled:opacity-50 pointer-coarse:h-11";
const SECONDARY =
  "h-9 cursor-pointer rounded-control border border-input px-3 text-sm font-semibold hover:bg-accent disabled:opacity-50 pointer-coarse:h-11";

/**
 * The final pass's transcript review: 🔴 이상한 점 (잘못 들은 듯한 단어, 앞뒤 모순, 확인할 숫자) and 🔵 고친 문장.
 * 수락 applies a fix to the transcript, 되돌리기 undoes it, 직접 수정 types the words yourself (🔵 and 🔴); 확인함 on a
 * flag only changes its state. 🟣 용어: a term to change across the transcript, the report and the meeting map
 * (`from → to (n곳)`): 수락, 직접 수정 (type the words), 건너뛰기, and 되돌리기 once accepted. Manage access only acts.
 */
export function ReviewList<D>({
  meetingId,
  items,
  terms = [],
  canEdit,
  onDetail,
}: {
  meetingId: string;
  items: ReviewItem[];
  terms?: TermReviewDto[];
  canEdit: boolean;
  /** The meeting detail the review and terms routes answer with. */
  onDetail: (d: D) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  if (!items.length && !terms.length) return null;

  async function send(path: "review" | "terms", itemId: string, action: ReviewAction | TermAction, text?: string) {
    setBusy(itemId);
    setError(null);
    try {
      const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/${path}/${encodeURIComponent(itemId)}`, {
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
  const act = (item: ReviewItem, action: ReviewAction, text?: string) => send("review", item.id, action, text);
  const actTerm = (item: TermReviewDto, action: TermAction, text?: string) => send("terms", item.id, action, text);

  /** The inline 직접 수정 form of one row. */
  const editForm = (id: string, label: string, maxLength: number, apply: (text: string) => void) =>
    editing?.id === id && (
      <form
        className="flex w-full flex-wrap items-center gap-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (editing.text.trim()) apply(editing.text);
        }}
      >
        <input
          autoFocus
          aria-label={label}
          value={editing.text}
          maxLength={maxLength}
          onChange={(e) => setEditing({ id, text: e.target.value })}
          onKeyDown={(e) => e.key === "Escape" && setEditing(null)}
          className="h-9 min-w-0 flex-1 rounded-control border border-input bg-background px-3 text-sm pointer-coarse:h-11"
        />
        <button type="submit" disabled={busy === id || !editing.text.trim()} className={PRIMARY}>
          적용
        </button>
        <button type="button" onClick={() => setEditing(null)} className={SECONDARY}>
          취소
        </button>
      </form>
    );

  return (
    <section aria-labelledby="review-title" data-testid="review-list" className="rounded-tile border border-border bg-card shadow-card">
      <div className="flex h-12 items-center border-b border-border px-4">
        <h2 id="review-title" className="text-base">
          받아쓰기 검토 <span className="text-sm font-normal text-muted-foreground">{items.length + terms.length}개</span>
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
            {canEdit && editForm(it.id, "고칠 말", 2000, (text) => void act(it, "edit", text))}
            {canEdit && editing?.id !== it.id && (
              <div className="flex shrink-0 gap-1.5">
                {it.state !== "accepted" && (
                  <button type="button" disabled={busy === it.id} onClick={() => act(it, "accept")} className={PRIMARY}>
                    {it.kind === "flag" && !it.suggestion ? "확인함" : "수락"}
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy === it.id}
                  onClick={() => setEditing({ id: it.id, text: it.suggestion ?? "" })}
                  className={SECONDARY}
                >
                  직접 수정
                </button>
                {it.state === "accepted" && it.suggestion && (
                  <button type="button" disabled={busy === it.id} onClick={() => act(it, "revert")} className={SECONDARY}>
                    되돌리기
                  </button>
                )}
              </div>
            )}
          </li>
        ))}
        {terms.map((t) => (
          <li key={t.id} data-testid="term-item" data-state={t.state} className="flex flex-wrap items-start gap-3 px-4 py-3">
            <span aria-hidden className="pt-0.5">
              🟣
            </span>
            <div className="min-w-0 flex-1 text-[0.9375rem] leading-relaxed">
              <p>
                <span className="sr-only">용어: </span>
                <span className={cn(t.state === "accepted" && "text-muted-foreground line-through")}>{t.from}</span>
                <span aria-hidden className="mx-1.5 text-muted-foreground">→</span>
                <span className="font-semibold">{t.to}</span>
                <span className="ml-1.5 text-sm text-muted-foreground">({t.occurrences}곳)</span>
              </p>
              <p className="text-sm text-muted-foreground">
                {t.reason}
                {t.state === "accepted" && " · 수락함"}
                {t.state === "accepted" && t.edited && " · 직접 고침"}
                {t.state === "skipped" && " · 건너뜀"}
                {t.state === "reverted" && " · 되돌림"}
              </p>
            </div>
            {canEdit && editForm(t.id, "바꿀 말", 100, (text) => void actTerm(t, "edit", text))}
            {canEdit && editing?.id !== t.id && (
              <div className="flex shrink-0 gap-1.5">
                {t.state !== "accepted" && (
                  <>
                    <button type="button" disabled={busy === t.id} onClick={() => actTerm(t, "accept")} className={PRIMARY}>
                      수락
                    </button>
                    <button type="button" disabled={busy === t.id} onClick={() => setEditing({ id: t.id, text: t.to })} className={SECONDARY}>
                      직접 수정
                    </button>
                  </>
                )}
                {(t.state === "open" || t.state === "reverted") && (
                  <button type="button" disabled={busy === t.id} onClick={() => actTerm(t, "skip")} className={SECONDARY}>
                    건너뛰기
                  </button>
                )}
                {t.state === "accepted" && (
                  <button type="button" disabled={busy === t.id} onClick={() => actTerm(t, "revert")} className={SECONDARY}>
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
