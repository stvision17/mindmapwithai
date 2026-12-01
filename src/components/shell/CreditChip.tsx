"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { AI_USAGE_CHANGED, creditState, monthLabel, usd2, won, wonSign, type CreditSummary, type CreditTone } from "@/lib/aiCredit";

const REFRESH_MS = 60_000;

async function fetchCredit(): Promise<CreditSummary | null> {
  try {
    const res = await fetch("/api/ai/credit", { cache: "no-store" });
    return res.ok ? ((await res.json()) as CreditSummary) : null;
  } catch {
    return null; // offline: keep the last figures
  }
}

const TONE_CLS: Record<CreditTone, string> = {
  normal: "bg-muted text-foreground hover:bg-accent",
  warning: "bg-warning-soft text-warning hover:brightness-95",
  danger: "bg-destructive-soft text-destructive hover:brightness-95",
};

/**
 * This month's AI credit in the top bar: 총 / 한도 and 내 사용량 in won (just the percent on
 * phones), with a popover for the details. Refreshes on mount, on focus, every minute while the
 * tab is visible, and on the `ai-usage-changed` window event.
 */
export function CreditChip({ isAdmin }: { isAdmin: boolean }) {
  const [data, setData] = useState<CreditSummary | null>(null);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  const load = useCallback(() => {
    void fetchCredit().then((d) => d && setData(d));
  }, []);

  useEffect(() => {
    const refresh = () => load();
    const onVisible = () => document.visibilityState === "visible" && load();
    const first = setTimeout(refresh, 0);
    window.addEventListener("focus", refresh);
    window.addEventListener(AI_USAGE_CHANGED, refresh);
    document.addEventListener("visibilitychange", onVisible);
    const timer = setInterval(onVisible, REFRESH_MS);
    return () => {
      clearTimeout(first);
      window.removeEventListener("focus", refresh);
      window.removeEventListener(AI_USAGE_CHANGED, refresh);
      document.removeEventListener("visibilitychange", onVisible);
      clearInterval(timer);
    };
  }, [load]);

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      btnRef.current?.focus();
    };
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [open]);

  if (!data) return null;
  const { percent, tone, spent } = creditState(data);
  const hasBudget = percent !== null;
  const narrow = hasBudget ? `AI ${percent}%` : spent ? "AI" : "AI 한도 없음";

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        ref={btnRef}
        type="button"
        data-testid="credit-chip"
        data-tone={tone}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-haspopup="dialog"
        title="이번 달 AI 크레딧 사용량"
        onClick={() => {
          if (!open) load();
          setOpen(!open);
        }}
        className={cn(
          "inline-flex h-11 cursor-pointer items-center gap-1 rounded-control px-2 text-sm font-semibold whitespace-nowrap tabular-nums transition-colors duration-150 md:px-2.5",
          TONE_CLS[tone],
        )}
      >
        <span className="md:hidden">{narrow}</span>
        <span className="flex flex-col items-start leading-tight max-md:hidden">
          <span>
            AI {wonSign(data.totalKrw)} / {hasBudget ? wonSign(data.budgetKrw) : "한도 없음"}
          </span>
          <span className={cn("text-xs font-medium", tone === "normal" && "text-muted-foreground")}>내 {wonSign(data.mineKrw)}</span>
        </span>
        {spent && <span className="rounded-sm bg-destructive px-1 text-xs font-bold text-background">소진</span>}
      </button>

      {open && (
        <div
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-label="AI 크레딧 사용량"
          tabIndex={-1}
          data-testid="credit-popover"
          className={cn(
            "z-50 rounded-xl border border-border bg-popover p-4 text-popover-foreground shadow-raised outline-none",
            "max-md:fixed max-md:right-3 max-md:top-[4.25rem] max-md:w-[min(20rem,calc(100vw-1.5rem))] md:absolute md:top-full md:right-0 md:mt-2 md:w-80",
          )}
        >
          <p className="text-sm font-semibold">이번 달 AI 크레딧 · {monthLabel(data.month)}</p>
          {data.exhausted && (
            <p role="status" className="mt-2 rounded-lg bg-destructive-soft px-2.5 py-1.5 text-sm font-medium text-destructive">
              AI 크레딧이 소진되었어요
            </p>
          )}
          {hasBudget && (
            <div
              role="progressbar"
              aria-label="한도 대비 총사용량"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.min(100, percent)}
              className="mt-3 h-2 overflow-hidden rounded-full bg-muted"
            >
              <div
                className={cn("h-full rounded-full", tone === "danger" ? "bg-destructive" : tone === "warning" ? "bg-warning" : "bg-primary")}
                style={{ width: `${Math.min(100, percent)}%` }}
              />
            </div>
          )}
          <dl className="mt-3 space-y-2 text-sm">
            <Row label="한도" value={hasBudget ? won(data.budgetKrw) : "한도 없음"} sub={hasBudget ? usd2(data.budgetUsd) : undefined} />
            <Row
              label="총사용량"
              value={won(data.totalKrw)}
              sub={`${usd2(data.totalUsd)}${hasBudget ? ` · 한도의 ${percent}%` : ""}`}
            />
            <Row label="내 사용량" value={won(data.mineKrw)} sub={usd2(data.mineUsd)} />
            <Row label="내 AI 사용 횟수" value={`${data.used}/${data.limit}회`} />
          </dl>
          <div className="mt-3 space-y-1 border-t border-border pt-3 text-xs text-muted-foreground">
            <p>환율 1달러 = {won(data.rate)} (관리자 설정)</p>
            <p>예상 금액이에요. 실제 청구와 조금 다를 수 있어요.</p>
          </div>
          {isAdmin && (
            <Link
              href="/admin/ai"
              onClick={() => setOpen(false)}
              className="mt-3 inline-flex min-h-11 items-center text-sm font-semibold text-primary hover:underline"
            >
              자세히 → 관리자 AI
            </Link>
          )}
        </div>
      )}
    </div>
  );
}

function Row({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right">
        <span className="font-semibold tabular-nums">{value}</span>
        {sub && <span className="ml-1.5 text-xs text-muted-foreground tabular-nums">{sub}</span>}
      </dd>
    </div>
  );
}
