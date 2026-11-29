"use client";

import { useState } from "react";
import { Send } from "lucide-react";
import { Button } from "@/components/ui/button";

export type MailKind = "invite" | "digest" | "meeting_report" | "signup";
export type MailPrefs = Record<MailKind, boolean>;

const LABELS: { kind: MailKind; label: string; adminOnly?: boolean }[] = [
  { kind: "invite", label: "초대받았을 때" },
  { kind: "digest", label: "오늘 일정 아침 알림 (오전 8시)" },
  { kind: "meeting_report", label: "회의 보고서가 완성됐을 때" },
  { kind: "signup", label: "새 가입 신청 (관리자)", adminOnly: true },
];

export function MailSection({
  enabled,
  isAdmin,
  hasAddress,
  prefs: initial,
}: {
  enabled: boolean;
  isAdmin: boolean;
  hasAddress: boolean;
  prefs: MailPrefs;
}) {
  const [prefs, setPrefs] = useState(initial);
  const [busy, setBusy] = useState<MailKind | "test" | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  if (!enabled) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="mail-off">
        메일 기능이 아직 꺼져 있어요 (관리자가 메일 서버를 설정하면 켜져요)
      </p>
    );
  }

  async function toggle(kind: MailKind, on: boolean) {
    setBusy(kind);
    setError("");
    setNotice("");
    try {
      const res = await fetch("/api/account/mail-prefs", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ [kind]: on }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.message ?? "저장하지 못했어요");
        return;
      }
      setPrefs(body.prefs);
      setNotice("저장했어요");
    } finally {
      setBusy(null);
    }
  }

  async function sendTest() {
    setBusy("test");
    setError("");
    setNotice("");
    try {
      const res = await fetch("/api/account/test-mail", { method: "POST" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.message ?? "보내지 못했어요");
        return;
      }
      setNotice(`${body.to} 로 시험 메일을 보냈어요`);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-4" data-testid="mail-section">
      <p className="text-sm text-muted-foreground">메일에는 제목과 열기 링크만 들어가요. 메모·보고서 내용은 넣지 않아요.</p>
      {!hasAddress && (
        <p className="text-sm text-muted-foreground" data-testid="mail-no-address">
          계정 정보에 연락용 이메일을 넣으면 받을 수 있어요
        </p>
      )}
      <ul className="space-y-1">
        {LABELS.filter((l) => !l.adminOnly || isAdmin).map((l) => (
          <li key={l.kind}>
            <label className="flex min-h-11 cursor-pointer items-center gap-3">
              <input
                type="checkbox"
                data-testid={`mail-pref-${l.kind}`}
                checked={prefs[l.kind]}
                disabled={busy !== null}
                onChange={(e) => toggle(l.kind, e.target.checked)}
                className="size-5 shrink-0 accent-[var(--primary)]"
              />
              <span className="text-sm">{l.label}</span>
            </label>
          </li>
        ))}
      </ul>
      <Button type="button" variant="outline" disabled={busy !== null || !hasAddress} onClick={sendTest}>
        <Send aria-hidden />
        시험 메일 보내기
      </Button>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-sm text-muted-foreground">
          {notice}
        </p>
      )}
    </div>
  );
}
