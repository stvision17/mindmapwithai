"use client";

import Link from "next/link";
import { useState } from "react";
import type { ScheduleCandidate } from "@/server/meetings/types";
import { cn } from "@/lib/utils";

const mmss = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

type Draft = { title: string; startDate: string; endDate: string };

/**
 * 일정 검토: the schedules the final pass found in the meeting. 승인 adds one to the project's schedule (title and
 * dates can be changed first), 건너뛰기 drops it, 승인 취소 turns an approval into 건너뜀 (the schedule stays). Needs
 * manage access to the meeting and an owner or editor role in the project (`canAdd`).
 */
export function ScheduleReview<D>({
  meetingId,
  meetingTitle,
  items,
  canEdit,
  canAdd,
  onDetail,
}: {
  meetingId: string;
  meetingTitle: string;
  items: ScheduleCandidate[];
  canEdit: boolean;
  canAdd: boolean;
  /** The meeting detail the schedules route answers with. */
  onDetail: (d: D) => void;
}) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!items.length) return null;

  const draftOf = (c: ScheduleCandidate): Draft =>
    drafts[c.id] ?? { title: `${meetingTitle} · ${c.title}`.slice(0, 200), startDate: c.startDate, endDate: c.endDate };
  const patch = (c: ScheduleCandidate, p: Partial<Draft>) => setDrafts((d) => ({ ...d, [c.id]: { ...draftOf(c), ...p } }));

  async function act(c: ScheduleCandidate, body: Record<string, unknown>) {
    setBusy(c.id);
    setError(null);
    try {
      const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/schedules/${encodeURIComponent(c.id)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) setError((json as { message?: string } | null)?.message ?? "바꾸지 못했어요");
      else onDetail(json as D);
    } catch {
      setError("네트워크 오류로 바꾸지 못했어요");
    } finally {
      setBusy(null);
    }
  }

  const btn = "h-9 cursor-pointer rounded-control px-3 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:h-11";
  const input = "h-9 rounded-control border border-input bg-background px-2 text-sm pointer-coarse:h-11";

  return (
    <section aria-labelledby="schedule-review-title" data-testid="schedule-review" className="rounded-tile border border-border bg-card shadow-card">
      <div className="flex h-12 items-center border-b border-border px-4">
        <h2 id="schedule-review-title" className="text-base">
          일정 검토 <span className="text-sm font-normal text-muted-foreground">{items.length}개</span>
        </h2>
      </div>
      {error && (
        <p role="alert" className="mx-4 mt-3 rounded-control bg-destructive-soft px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}
      {canEdit && !canAdd && (
        <p className="mx-4 mt-3 text-sm text-muted-foreground">이 프로젝트에 일정을 추가할 권한이 없어요</p>
      )}
      <ul className="divide-y divide-border">
        {items.map((c) => {
          const d = draftOf(c);
          const open = c.state !== "approved";
          // an approved row shows what was saved, not the AI's first guess
          const shown = c.state === "approved" && c.approved ? { ...c, ...c.approved } : c;
          return (
            <li key={c.id} data-testid="schedule-candidate" data-state={c.state} className="space-y-2 px-4 py-3">
              <p className="text-[0.9375rem] leading-relaxed">
                <span className={cn("font-semibold", c.state === "skipped" && "text-muted-foreground line-through")}>{shown.title}</span>
                <span className="ml-2 text-sm text-muted-foreground">
                  {shown.startDate}
                  {shown.endDate !== shown.startDate && ` ~ ${shown.endDate}`}
                  {c.timeText && ` · ${c.timeText}`}
                  {c.assignee && ` · ${c.assignee}`}
                </span>
              </p>
              <p className="break-words text-sm text-muted-foreground">
                <span className="tabular-nums">{mmss(c.atMs)}</span> “{c.quote}”
                {c.state === "approved" && " · 승인함"}
                {c.state === "skipped" && " · 건너뜀"}
              </p>
              {canEdit && open && (
                <form
                  className="flex flex-wrap items-center gap-1.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (canAdd && d.title.trim()) void act(c, { action: "approve", ...d });
                  }}
                >
                  <input
                    type="date"
                    aria-label="시작일"
                    value={d.startDate}
                    onChange={(e) => patch(c, { startDate: e.target.value, ...(d.endDate < e.target.value ? { endDate: e.target.value } : {}) })}
                    className={input}
                  />
                  <span aria-hidden className="text-muted-foreground">~</span>
                  <input type="date" aria-label="종료일" value={d.endDate} min={d.startDate} onChange={(e) => patch(c, { endDate: e.target.value })} className={input} />
                  <input
                    aria-label="일정 제목"
                    value={d.title}
                    maxLength={200}
                    onChange={(e) => patch(c, { title: e.target.value })}
                    className={cn(input, "min-w-0 flex-1 basis-48")}
                  />
                  <button
                    type="submit"
                    disabled={!canAdd || busy === c.id || !d.title.trim() || !d.startDate || !d.endDate}
                    className={cn(btn, "bg-primary-soft text-primary-soft-foreground")}
                  >
                    승인
                  </button>
                  {c.state === "open" && (
                    <button
                      type="button"
                      disabled={busy === c.id}
                      onClick={() => void act(c, { action: "skip" })}
                      className={cn(btn, "border border-input hover:bg-accent")}
                    >
                      건너뛰기
                    </button>
                  )}
                </form>
              )}
              {c.state === "approved" && (
                <div className="flex items-center gap-3 text-sm">
                  <Link href="/?view=table" className="text-primary underline underline-offset-2">
                    일정 보기
                  </Link>
                  {canEdit && (
                    <button
                      type="button"
                      disabled={busy === c.id}
                      onClick={() => void act(c, { action: "cancel" })}
                      className={cn(btn, "border border-input hover:bg-accent")}
                    >
                      승인 취소
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
