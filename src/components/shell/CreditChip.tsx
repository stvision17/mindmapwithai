"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState, type FocusEvent } from "react";
import { cn } from "@/lib/utils";
import { AI_USAGE_CHANGED, creditBar, creditState, monthLabel, usd2, won, wonSign, type CreditSummary, type CreditTone } from "@/lib/aiCredit";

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
 * Below the breakpoint the chip shows only the short label and the popover is pinned to the
 * viewport. The app top bar switches at md; the map editor's busier bar at xl. (Static class
 * names so Tailwind sees them.)
 */
const COMPACT = {
  md: { short: "md:hidden", wide: "max-md:hidden", pad: "md:px-2.5", skeleton: "w-14 md:w-48", pop: "max-md:fixed max-md:right-3 max-md:top-[4.25rem] max-md:w-[min(20rem,calc(100vw-1.5rem))] md:absolute md:top-full md:right-0 md:mt-2 md:w-80" },
  xl: { short: "xl:hidden", wide: "max-xl:hidden", pad: "xl:px-2.5", skeleton: "w-14 xl:w-48", pop: "max-xl:fixed max-xl:right-3 max-xl:top-[4.25rem] max-xl:w-[min(20rem,calc(100vw-1.5rem))] xl:absolute xl:top-full xl:right-0 xl:mt-2 xl:w-80" },
} as const;

/**
 * This month's AI credit in a top bar: 총 / 한도 and 내 사용량 in won (a short label on narrow
 * screens), with a popover for the details. Refreshes on mount, on focus, every minute while the
 * tab is visible, and on the `ai-usage-changed` window event.
 */
export function CreditChip({ isAdmin, compactBelow = "md" }: { isAdmin: boolean; compactBelow?: keyof typeof COMPACT }) {
  const [data, setData] = useState<CreditSummary | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const inflight = useRef(false);
  const again = useRef(false);
  const panelId = useId();
  const c = COMPACT[compactBelow];

  // One request at a time: a trigger during a request queues exactly one more, so an older
  // response can never land after a newer one.
  const load = useCallback(() => {
    const run = () => {
      inflight.current = true;
      void fetchCredit()
        .then((d) => {
          if (d) setData(d);
          else setFailed(true);
        })
        .finally(() => {
          inflight.current = false;
          if (again.current) {
            again.current = false;
            run();
          }
        });
    };
    if (inflight.current) again.current = true;
    else run();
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

  // Focus leaving the chip and its popover (Tab past the last link, etc.) closes it.
  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    // null relatedTarget (Safari doesn't focus clicked buttons; clicks outside) is left to the pointerdown handler
    if (open && e.relatedTarget && !rootRef.current?.contains(e.relatedTarget as Node)) setOpen(false);
  };

  if (!data) {
    // Hold the chip's place until the first answer so the bar doesn't jump; nothing if it fails.
    return failed ? null : (
      <div aria-hidden data-testid="credit-chip-skeleton" className={cn("h-11 shrink-0 animate-pulse rounded-control bg-muted", c.skeleton)} />
    );
  }
  const { percent, tone, spent } = creditState(data);
  const hasBudget = percent !== null;
  const bar = creditBar(data);
  // Short label: 소진 alone when spent (no percent, no badge) so it stays narrow on phones.
  const short = spent ? "AI 소진" : hasBudget ? `AI ${percent}%` : "AI";
  const label = [
    `AI 크레딧 사용량${hasBudget ? ` ${percent}%` : ""}`,
    `총 ${won(data.totalKrw)} / 한도 ${hasBudget ? won(data.budgetKrw) : "없음"}`,
    `내 ${won(data.mineKrw)}`,
    ...(bar ? [barText(bar)] : []),
    ...(spent ? ["소진"] : []),
  ].join(", ");

  return (
    <div ref={rootRef} onBlur={onBlur} className="relative shrink-0">
      <button
        ref={btnRef}
        type="button"
        data-testid="credit-chip"
        data-tone={tone}
        aria-label={label}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-haspopup="dialog"
        title="이번 달 AI 크레딧 사용량"
        onClick={() => {
          if (!open) load();
          setOpen(!open);
        }}
        className={cn(
          "inline-flex h-11 cursor-pointer items-center gap-1 rounded-control px-2 text-sm font-semibold whitespace-nowrap tabular-nums transition-colors duration-150",
          c.pad,
          TONE_CLS[tone],
        )}
      >
        <span className={c.short}>{short}</span>
        <span className={cn("flex items-center gap-1", c.wide)}>
          {bar ? (
            <span className="flex w-44 flex-col gap-1 leading-tight">
              <BudgetBar bar={bar} tone={tone} className="h-2" />
              <span className={cn("text-xs font-medium", tone === "normal" && "text-muted-foreground")}>AI {barText(bar)}</span>
            </span>
          ) : (
            <span className="flex flex-col items-start leading-tight">
              <span>AI {wonSign(data.totalKrw)} / 한도 없음</span>
              <span className={cn("text-xs font-medium", tone === "normal" && "text-muted-foreground")}>내 {wonSign(data.mineKrw)}</span>
            </span>
          )}
          {spent && <span className="rounded-sm bg-destructive px-1 text-xs font-bold text-background">소진</span>}
        </span>
      </button>

      {open && (
        <div
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-label="AI 크레딧 사용량"
          tabIndex={-1}
          data-testid="credit-popover"
          className={cn("z-50 rounded-xl border border-border bg-popover p-4 text-popover-foreground shadow-raised outline-none", c.pop)}
        >
          <p className="text-sm font-semibold">이번 달 AI 크레딧 · {monthLabel(data.month)}</p>
          {data.exhausted && (
            <p role="status" className="mt-2 rounded-lg bg-destructive-soft px-2.5 py-1.5 text-sm font-medium text-destructive">
              AI 크레딧이 소진되었어요
            </p>
          )}
          {bar && (
            <div className="mt-3">
              <BudgetBar bar={bar} tone={tone} className="h-3" track="bg-muted" />
              <p className="mt-1.5 flex justify-between text-xs tabular-nums">
                <Legend swatch={TONE_FILL[tone]} label={`내 ${bar.mine}%`} />
                <Legend swatch={cn(TONE_FILL[tone], "opacity-40")} label={`전체 ${bar.total}%`} />
                <Legend swatch="bg-muted border border-border" label={`남음 ${bar.left}%`} />
              </p>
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

const TONE_FILL: Record<CreditTone, string> = { normal: "bg-primary", warning: "bg-warning", danger: "bg-destructive" };

type Bar = NonNullable<ReturnType<typeof creditBar>>;
const barText = (b: Bar) => `내 ${b.mine}% · 전체 ${b.total}% · 남음 ${b.left}%`;

/** One budget bar: 내 사용 (solid), everyone else's (faded) on top of the 남은 한도 track. */
function BudgetBar({ bar, tone, className, track = "bg-background" }: { bar: Bar; tone: CreditTone; className?: string; track?: string }) {
  return (
    <span
      role="progressbar"
      aria-label="한도 대비 총사용량"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.min(100, bar.total)}
      aria-valuetext={barText(bar)}
      data-testid="credit-bar"
      className={cn("flex w-full overflow-hidden rounded-full", track, className)}
    >
      <span className={cn("h-full", TONE_FILL[tone])} style={{ width: `${bar.mineWidth}%` }} />
      <span className={cn("h-full opacity-40", TONE_FILL[tone])} style={{ width: `${bar.othersWidth}%` }} />
    </span>
  );
}

function Legend({ swatch, label }: { swatch: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span aria-hidden className={cn("size-2.5 rounded-sm", swatch)} />
      {label}
    </span>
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
