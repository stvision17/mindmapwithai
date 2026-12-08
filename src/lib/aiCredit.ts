/** Shared by the credit chip (client) and its tests: no server imports here. */

/** Fired on `window` after an AI request finishes, so the credit chip refreshes. */
export const AI_USAGE_CHANGED = "ai-usage-changed";

export function notifyAiUsageChanged(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(AI_USAGE_CHANGED));
}

/** What `GET /api/ai/credit` returns (see `creditSummary`). */
export type CreditSummary = {
  /** 'YYYY-MM' (KST). */
  month: string;
  /** Won per USD used for the KRW figures. */
  rate: number;
  budgetUsd: number;
  totalUsd: number;
  mineUsd: number;
  budgetKrw: number;
  totalKrw: number;
  mineKrw: number;
  exhausted: boolean;
  /** The caller's AI requests this month (all of them, CLI included) and the monthly limit. */
  used: number;
  limit: number;
};

export type CreditTone = "normal" | "warning" | "danger";

/**
 * Percent of the budget spent (null with no budget) and the chip tone: warning from 80%,
 * danger ("소진") from 100% or while the API credit is marked exhausted.
 */
export function creditState(s: Pick<CreditSummary, "budgetUsd" | "totalUsd" | "exhausted">): {
  percent: number | null;
  tone: CreditTone;
  spent: boolean;
} {
  const budget = Number.isFinite(s.budgetUsd) && s.budgetUsd > 0 ? s.budgetUsd : 0;
  const total = Number.isFinite(s.totalUsd) && s.totalUsd > 0 ? s.totalUsd : 0;
  const ratio = budget > 0 ? total / budget : null;
  const spent = s.exhausted || (ratio !== null && ratio >= 1);
  return {
    // floored (with a float-noise epsilon) so 99.6% never reads "100%" while it isn't spent
    percent: ratio === null ? null : Math.floor(ratio * 100 + 1e-9),
    tone: spent ? "danger" : ratio !== null && ratio >= 0.8 ? "warning" : "normal",
    spent,
  };
}

/**
 * One budget bar: widths (0–100, unrounded) of 내 사용 and everyone else's, and floored labels
 * where 전체 + 남음 = 100. Null with no budget (nothing to measure against).
 */
export function creditBar(s: Pick<CreditSummary, "budgetUsd" | "totalUsd" | "mineUsd">): {
  mineWidth: number;
  othersWidth: number;
  mine: number;
  total: number;
  left: number;
} | null {
  const num = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);
  const budget = num(s.budgetUsd);
  if (!budget) return null;
  const total = num(s.totalUsd);
  const mine = Math.min(num(s.mineUsd), total);
  const pct = (n: number) => Math.min(100, (n / budget) * 100);
  const floor = (n: number) => Math.floor(n + 1e-9);
  const totalPct = floor((total / budget) * 100);
  return {
    mineWidth: pct(mine),
    othersWidth: pct(total) - pct(mine),
    mine: floor((mine / budget) * 100),
    total: totalPct,
    left: Math.max(0, 100 - totalPct),
  };
}

const krwFmt = new Intl.NumberFormat("ko-KR");

/** 12,345원 */
export const won = (n: number) => `${krwFmt.format(Number.isFinite(n) ? n : 0)}원`;
/** ₩12,345 */
export const wonSign = (n: number) => `₩${krwFmt.format(Number.isFinite(n) ? n : 0)}`;
/** $1.23 */
export const usd2 = (n: number) => `$${(Number.isFinite(n) ? n : 0).toFixed(2)}`;
/** '2026-12' → '2026년 12월' */
export function monthLabel(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return y && m ? `${y}년 ${m}월` : month;
}
