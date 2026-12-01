# AI 크레딧 사용량 표시 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Every signed-in user sees this month's AI credit at the top of the screen in won: 한도 (monthly credit budget), 총사용량 (everyone's API cost this month), 내 사용량 (my API cost this month).

**Architecture:** Service `creditSummary(db, userId, now)` in `src/server/ai/usage.ts` (reuses `kstMonthRange`, the `ai.creditBudgetUsd` setting, `ai_call_log` API costs). New setting `ai.krwPerUsd` (default 1400) edited on the admin AI page next to the budget. Route `GET /api/ai/credit`. Client chip `CreditChip` in `src/components/shell/AppShell.tsx` header with a small popover.

**Spec:** user request 2026-12-02 「크레딧 사용량을 표기해 — 한도, 총사용량, 내가 쓴 사용량」; answers: 금액(원) 기준; 모든 사용자, 화면 위쪽 막대.

## Global Constraints

- Month = KST calendar month (`kstMonthRange`). Costs = `sum(cost_usd_estimate)` where `via = 'api'` (CLI calls don't use the API credit — same rule as `monthlyAiReport`).
- 한도 = `ai.creditBudgetUsd` (default `AI_BUDGET_DEFAULT` = 100). Budget 0 → chip shows 「AI 한도 없음」 style text instead of a ratio.
- KRW = USD × `ai.krwPerUsd` (default 1400, admin-editable integer 500–5000), rounded to whole won, formatted with `Intl.NumberFormat("ko-KR")` + 「원」. Popover also shows USD to 2 decimals and the rate used: 「환율 1달러 = 1,400원 (관리자 설정)」.
- Chip text (compact): `AI ₩{총} / ₩{한도}` and `내 ₩{내}`; on narrow screens (< sm) just `AI {percent}%`. Colour: normal; ≥ 80% warning tone; ≥ 100% or credit exhausted (`ai.creditExhausted` set) destructive tone with 「소진」.
- Popover (click/tap, keyboard accessible): 이번 달(YYYY년 M월) · 한도 · 총사용량 (% of 한도) · 내 사용량 · 내 AI 사용 횟수 `{used}/{limit}회` (from `ai_usage` + `ai.monthlyLimit`) · footnote 「예상 금액이에요. 실제 청구와 조금 다를 수 있어요.」 Admins also get a link 「자세히 → 관리자 AI」 to `/admin/ai`.
- Every signed-in, active user may call the route (it reveals only totals and the caller's own figures, never other users). Unauthenticated → 401.
- Refresh: on mount, on window focus, every 60 s while visible, and after any AI action completes (dispatch a `window` event `ai-usage-changed` from the existing AI call sites on success; the chip listens).
- No new DB table; the rate is an `app_setting` row.

## Review Focus

1. A user with no calls this month sees ₩0 and the right 한도/총.
2. CLI-fallback calls (master) are not counted in 총/내 KRW (API credit only) but do count in the 회 count (that is the existing `ai_usage` behaviour).
3. Meeting AI cost appears in the meeting creator's 내 사용량 (calls are logged with the creator's user id).
4. Month boundary: a call at 00:30 KST on the 1st counts in the new month.
5. Budget 0 and exhausted states render without NaN/Infinity.

---

### Task 1: Credit chip

**Files:** `src/server/ai/usage.ts` (+ `creditSummary`), `src/server/services/settings.ts` (`AI_KRW_PER_USD_KEY`, getter, default 1400), `src/app/api/ai/credit/route.ts`, `src/app/api/admin/ai/route.ts` + `src/app/(app)/admin/ai/page.tsx` (rate field beside 월 크레딧 예산), `src/components/shell/CreditChip.tsx`, `src/components/shell/AppShell.tsx`, AI call sites (dispatch `ai-usage-changed`).
**Tests:** `tests/services/credit-summary.test.ts` (Review Focus 1–5), route auth test, e2e `tests/e2e/credit-chip.spec.ts` (chip visible for a normal user, popover lists 한도/총사용량/내 사용량 in 원; after an AI action with `AI_FAKE` the 내 value refreshes).

**Interfaces (produces):** `creditSummary(db, userId, now?) → { month: string; rate: number; budgetUsd: number; totalUsd: number; mineUsd: number; budgetKrw: number; totalKrw: number; mineKrw: number; exhausted: boolean; used: number; limit: number }`.

- [x] Step 1: service tests → FAIL; implement → PASS.
- [x] Step 2: route + admin rate setting (with validation) + tests.
- [x] Step 3: chip + popover + refresh triggers.
- [x] Step 4: vitest all, tsc; pre-build `.next-e2e`; e2e credit-chip, admin, ai, shell, screens at 4 workers.
- [x] Step 5: commit `feat(ai): monthly credit usage chip in the top bar (budget, total, mine in won)`.
