"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { CalendarPlus, Check, Copy, RefreshCw, Unlink } from "lucide-react";
import { Button } from "@/components/ui/button";

export interface FeedInfo {
  createdAt: string;
  lastUsedAt: string | null;
}

const day = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(new Date(iso));
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" }) : "사용 기록 없음");

export function CalendarFeedSection({ feed }: { feed: FeedInfo | null }) {
  const router = useRouter();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  async function create() {
    if (feed && !window.confirm("새 주소를 만들까요? 예전 주소를 넣은 달력은 바로 끊겨요.")) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/account/calendar-feed", { method: "POST" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.message ?? "구독 주소를 만들지 못했어요");
        return;
      }
      setFresh(body.url);
      setCopied(false);
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!window.confirm("구독 주소를 끊을까요? 이 주소를 넣은 달력에서 일정이 더 이상 갱신되지 않아요.")) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/account/calendar-feed", { method: "DELETE" });
      if (!res.ok) {
        setError((await res.json().catch(() => ({}))).message ?? "끊지 못했어요");
        return;
      }
      setFresh(null);
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setError("복사하지 못했어요. 직접 선택해서 복사해 주세요");
    }
  }

  return (
    <div className="space-y-4" data-testid="calendar-feed">
      <p className="text-sm text-muted-foreground">
        구글·애플 달력에 이 주소를 넣으면 내 프로젝트 일정이 보여요. 주소는 지금 한 번만 보여요.
      </p>
      <ul className="space-y-1 text-sm text-muted-foreground">
        <li>구글: 다른 캘린더 + → URL로 추가</li>
        <li>아이폰: 설정 → 캘린더 → 계정 → 구독 캘린더 추가</li>
      </ul>

      {feed ? (
        <p className="text-sm text-muted-foreground" data-testid="calendar-feed-status">
          만든 날 {day(feed.createdAt)} · 마지막 사용 {when(feed.lastUsedAt)}
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">만든 구독 주소가 없어요.</p>
      )}

      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={busy} onClick={create}>
          {feed ? <RefreshCw aria-hidden /> : <CalendarPlus aria-hidden />}
          {feed ? "새 주소 만들기 (예전 주소는 끊겨요)" : "구독 주소 만들기"}
        </Button>
        {feed && (
          <Button type="button" variant="destructive" disabled={busy} onClick={remove}>
            <Unlink aria-hidden />
            끊기
          </Button>
        )}
      </div>

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}

      {fresh && (
        <div role="status" className="space-y-3 rounded-control border border-border bg-primary-soft p-4 text-sm">
          <p className="font-semibold">구독 주소를 만들었어요. 이 창을 닫으면 다시 볼 수 없어요.</p>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 break-all rounded bg-card p-2" data-testid="calendar-feed-url">
              {fresh}
            </code>
            <Button type="button" variant="outline" size="sm" onClick={() => copy(fresh)}>
              {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
              복사
            </Button>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setFresh(null);
              setCopied(false);
            }}
          >
            닫기
          </Button>
        </div>
      )}
    </div>
  );
}
