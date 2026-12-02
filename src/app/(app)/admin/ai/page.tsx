"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { AlertTriangle, LoaderCircle, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Panel } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { visibleModelFeatures } from "@/lib/meetings/ai-features";

type Row = { calls: number; cliCalls: number; webSearches: number; costUsd: number };
type Snapshot = {
  report: {
    month: string;
    totalCostUsd: number;
    apiCalls: number;
    cliCalls: number;
    webSearches: number;
    byUser: (Row & { userId: string | null; nickname: string | null; username: string | null })[];
    byFeature: (Row & { feature: string })[];
  };
  budgetUsd: number;
  krwPerUsd: number;
  exhausted: { since: string } | null;
  cliFallbackUserId: string | null;
  models: Record<string, string>;
  defaultModels: Record<string, string>;
  selectableModels: string[];
  searchModels: string[];
  apiConfigured: boolean;
  fake: boolean;
  meetingsEnabled: boolean;
};
type AdminUser = { id: string; username: string | null; nickname: string; role: string | null };

const FEATURE_LABEL: Record<string, string> = {
  expand: "가지 늘리기",
  search: "가지 늘리기 (웹 검색)",
  organize: "가지 정리하기",
  reduce: "가지 줄이기",
  summarize: "맵 요약",
  document: "문서화",
  recheck: "충전 확인",
  meeting_interim: "회의 중간 보고",
  meeting_final: "회의 최종 보고",
  meeting_terms: "회의 자료 핵심 용어",
  meeting_complete: "회의 맵 완성",
};
const MODEL_LABEL: Record<string, string> = {
  "claude-haiku-5-5": "Claude Haiku 5.5",
  "claude-sonnet-5-5": "Claude Sonnet 5.5",
  "claude-opus-5-5": "Claude Opus 5.5",
};
const usd = (n: number) => `$${n.toFixed(n < 1 ? 4 : 2)}`;
const fieldCls =
  "h-11 w-full rounded-control border border-input bg-card px-3 text-[0.9375rem] focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/25 focus-visible:outline-none";

export default function AdminAiPage() {
  const [data, setData] = useState<Snapshot | null>(null);
  const [admins, setAdmins] = useState<AdminUser[]>([]);
  const [budget, setBudget] = useState("");
  const [rate, setRate] = useState("");
  const [msg, setMsg] = useState("");
  const [rechecking, setRechecking] = useState(false);

  const apply = useCallback((s: Snapshot) => {
    setData(s);
    setBudget(String(s.budgetUsd));
    setRate(String(s.krwPerUsd));
  }, []);

  useEffect(() => {
    fetch("/api/admin/ai", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((s) => s && apply(s));
    fetch("/api/admin/users?status=active", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { users: [] }))
      .then((b: { users: AdminUser[] }) => setAdmins(b.users.filter((u) => u.role === "admin")));
  }, [apply]);

  async function put(body: Record<string, unknown>, ok = "저장했습니다") {
    const res = await fetch("/api/admin/ai", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const b = await res.json().catch(() => ({}));
    if (res.ok) apply(b as Snapshot);
    setMsg(res.ok ? ok : (b.message ?? "저장하지 못했습니다"));
  }

  async function recheck() {
    setRechecking(true);
    try {
      const res = await fetch("/api/admin/ai/recheck", { method: "POST" });
      const b = (await res.json().catch(() => ({}))) as { exhausted?: boolean; message?: string };
      setMsg(
        !res.ok
          ? (b.message ?? "확인하지 못했습니다")
          : b.exhausted
            ? "아직 사용할 수 없어요. 충전 상태를 다시 확인해 주세요"
            : "AI를 다시 쓸 수 있어요",
      );
      const s = await fetch("/api/admin/ai", { cache: "no-store" }).then((r) => r.json());
      apply(s);
    } finally {
      setRechecking(false);
    }
  }

  if (!data) {
    return (
      <p className="inline-flex items-center gap-2 text-muted-foreground">
        <LoaderCircle aria-hidden className="size-4 animate-spin" /> 불러오는 중…
      </p>
    );
  }

  const ratio = data.budgetUsd > 0 ? data.report.totalCostUsd / data.budgetUsd : 0;
  const pct = Math.min(100, Math.round(ratio * 100));

  return (
    <section className="space-y-5">
      <div>
        <h1 className="text-[1.75rem]">AI 사용량</h1>
        <p className="mt-1 text-muted-foreground">
          {data.report.month} (한국 시간) 기준 · 예상 비용은 토큰 수와 단가표로 계산한 추정치예요.
        </p>
      </div>

      {data.exhausted && (
        <div
          role="alert"
          className="flex flex-wrap items-start gap-3 rounded-xl border border-destructive/40 bg-destructive-soft p-4 text-destructive"
        >
          <AlertTriangle aria-hidden className="mt-0.5 size-5 shrink-0" />
          <div className="min-w-48 flex-1">
            <p className="font-semibold">AI 크레딧이 소진되었어요</p>
            <p className="text-sm">
              {new Date(data.exhausted.since).toLocaleString("ko-KR")}부터 일반 사용자는 AI를 쓸 수 없어요. 1시간마다 자동으로
              다시 확인해요.
            </p>
          </div>
          <Button variant="outline" onClick={recheck} disabled={rechecking}>
            {rechecking ? <LoaderCircle aria-hidden className="animate-spin" /> : <RefreshCw aria-hidden />}
            충전 완료
          </Button>
        </div>
      )}
      {!data.apiConfigured && (
        <p role="status" className="rounded-xl border border-border bg-muted p-4 text-sm text-muted-foreground">
          ANTHROPIC_API_KEY가 설정되지 않아 AI를 쓸 수 없어요.
        </p>
      )}
      {data.fake && (
        <p role="status" className="rounded-xl border border-border bg-muted p-4 text-sm text-muted-foreground">
          테스트용 가짜 AI(AI_FAKE=1)로 동작 중이에요.
        </p>
      )}

      <div className="grid gap-5 lg:grid-cols-2">
        <Panel title="이번 달 예상 비용" description="API 호출만 계산해요 (CLI 대체 호출은 제외)">
          <p className="text-3xl font-semibold tabular-nums">{usd(data.report.totalCostUsd)}</p>
          <div
            role="progressbar"
            aria-label="예산 대비 사용률"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
            className="mt-3 h-2.5 overflow-hidden rounded-full bg-muted"
          >
            <div className={cn("h-full rounded-full", ratio >= 0.9 ? "bg-destructive" : "bg-primary")} style={{ width: `${pct}%` }} />
          </div>
          <p className="mt-2 text-sm text-muted-foreground">
            예산 {usd(data.budgetUsd)}의 {Math.round(ratio * 100)}% · API {data.report.apiCalls}회 · CLI {data.report.cliCalls}회 · 웹 검색{" "}
            {data.report.webSearches}회 (1,000회당 $10)
          </p>
          <form
            className="mt-4 flex flex-wrap items-end gap-3"
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              void put({ budgetUsd: Number(budget), krwPerUsd: Number(rate) });
            }}
          >
            <label className="min-w-40 flex-1 space-y-1.5">
              <span className="text-sm font-medium">월 크레딧 예산 (USD)</span>
              <Input type="number" min={0} step="1" value={budget} onChange={(e) => setBudget(e.target.value)} />
            </label>
            <label className="min-w-40 flex-1 space-y-1.5">
              <span className="text-sm font-medium">환율 (1달러당 원)</span>
              <Input type="number" min={500} max={5000} step="1" value={rate} onChange={(e) => setRate(e.target.value)} />
            </label>
            <Button type="submit">저장</Button>
          </form>
        </Panel>

        <Panel title="기능별 모델" description="바꾸면 다음 요청부터 적용돼요">
          <div className="space-y-3">
            {visibleModelFeatures(data.defaultModels, data.meetingsEnabled).map((f) => (
              <label key={f} className="flex flex-wrap items-center gap-3">
                <span className="w-24 text-sm font-medium">{FEATURE_LABEL[f] ?? f}</span>
                <select
                  aria-label={`${FEATURE_LABEL[f] ?? f} 모델`}
                  value={data.models[f]}
                  onChange={(e) => void put({ models: { [f]: e.target.value } })}
                  className={cn(fieldCls, "min-w-48 flex-1")}
                >
                  {(f === "search" ? data.searchModels : data.selectableModels).map((m) => (
                    <option key={m} value={m}>
                      {MODEL_LABEL[m] ?? m}
                      {m === data.defaultModels[f] ? " (기본)" : ""}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>
        </Panel>
      </div>

      <Panel
        title="CLI 대체 사용자"
        description="크레딧이 소진됐을 때 이 PC의 claude CLI로 처리할 관리자 한 명이에요. 다른 사용자의 요청은 CLI로 보내지 않아요."
      >
        <select
          aria-label="CLI 대체 사용자"
          value={data.cliFallbackUserId ?? ""}
          onChange={(e) => void put({ cliFallbackUserId: e.target.value || null })}
          className={cn(fieldCls, "max-w-md")}
        >
          <option value="">지정 안 함</option>
          {admins.map((u) => (
            <option key={u.id} value={u.id}>
              {u.nickname} ({u.username})
            </option>
          ))}
        </select>
      </Panel>

      <div className="grid gap-5 lg:grid-cols-2">
        <UsageTable
          title="사용자별"
          head="사용자"
          rows={data.report.byUser.map((r) => ({
            key: r.userId ?? "system",
            label: r.userId ? `${r.nickname ?? "?"} (${r.username ?? "?"})` : "시스템",
            ...r,
          }))}
        />
        <UsageTable
          title="기능별"
          head="기능"
          rows={data.report.byFeature.map((r) => ({ key: r.feature, label: FEATURE_LABEL[r.feature] ?? r.feature, ...r }))}
        />
      </div>

      {msg && (
        <p role="status" className="text-sm text-muted-foreground">
          {msg}
        </p>
      )}
    </section>
  );
}

function UsageTable({ title, head, rows }: { title: string; head: string; rows: (Row & { key: string; label: string })[] }) {
  return (
    <Panel title={title}>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">이번 달 기록이 없어요.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-muted-foreground">
                <th className="py-2 pr-3 font-medium">{head}</th>
                <th className="py-2 pr-3 text-right font-medium">API</th>
                <th className="py-2 pr-3 text-right font-medium">CLI</th>
                <th className="py-2 pr-3 text-right font-medium">검색</th>
                <th className="py-2 text-right font-medium">예상 비용</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key} className="border-b border-border last:border-0">
                  <td className="py-2 pr-3">{r.label}</td>
                  <td className="py-2 pr-3 text-right tabular-nums">{r.calls}</td>
                  <td className="py-2 pr-3 text-right tabular-nums">{r.cliCalls}</td>
                  <td className="py-2 pr-3 text-right tabular-nums">{r.webSearches}</td>
                  <td className="py-2 text-right tabular-nums">{usd(r.costUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
