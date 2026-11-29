"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Check, Copy, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/input";

export interface TokenItem {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
}

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" }) : "사용 기록 없음");

export function TokensSection({ tokens }: { tokens: TokenItem[] }) {
  const router = useRouter();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<string | null>(null);
  const [copied, setCopied] = useState<"token" | "cmd" | null>(null);

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const name = String(new FormData(form).get("name") ?? "");
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/account/tokens", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.message ?? "토큰을 만들지 못했어요");
        return;
      }
      setFresh(body.token);
      setCopied(null);
      form.reset();
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  async function remove(t: TokenItem) {
    if (!window.confirm(`'${t.name}' 토큰을 삭제할까요? 이 토큰을 쓰는 연결은 바로 끊겨요.`)) return;
    setError("");
    const res = await fetch(`/api/account/tokens/${t.id}`, { method: "DELETE" });
    if (!res.ok) {
      setError((await res.json().catch(() => ({}))).message ?? "삭제하지 못했어요");
      return;
    }
    router.refresh();
  }

  async function copy(text: string, which: "token" | "cmd") {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(which);
    } catch {
      setError("복사하지 못했어요. 직접 선택해서 복사해 주세요");
    }
  }

  const command = fresh
    ? `claude mcp add --transport http mindmap ${window.location.origin}/mcp --header "Authorization: Bearer ${fresh}"`
    : "";

  return (
    <div className="space-y-5">
      <p className="text-sm text-muted-foreground">
        Claude CLI에서 내 마인드맵을 읽고 쓰려면 토큰이 필요해요. 토큰은 만들 때 한 번만 보여 주니 바로 복사해 두세요.
      </p>

      {tokens.length > 0 ? (
        <ul className="divide-y divide-border rounded-control border border-border">
          {tokens.map((t) => (
            <li key={t.id} className="flex items-center justify-between gap-3 p-3">
              <div className="min-w-0 text-sm">
                <p className="truncate font-semibold">{t.name}</p>
                <p className="text-muted-foreground">
                  <code>{t.prefix}…</code> · 만든 날 {fmt(t.createdAt)} · 마지막 사용 {fmt(t.lastUsedAt)}
                </p>
              </div>
              <Button type="button" variant="destructive" size="sm" onClick={() => remove(t)}>
                <Trash2 aria-hidden />
                삭제
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">만든 토큰이 없어요.</p>
      )}

      <form onSubmit={create} className="flex items-end gap-3">
        <div className="flex-1">
          <Field label="토큰 이름" name="name" required maxLength={60} placeholder="예: 내 노트북" />
        </div>
        <Button type="submit" disabled={busy}>
          토큰 만들기
        </Button>
      </form>

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}

      {fresh && (
        <div role="status" className="space-y-3 rounded-control border border-border bg-primary-soft p-4 text-sm">
          <p className="font-semibold">토큰을 만들었어요. 이 창을 닫으면 다시 볼 수 없어요.</p>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 break-all rounded bg-card p-2">{fresh}</code>
            <Button type="button" variant="outline" size="sm" onClick={() => copy(fresh, "token")}>
              {copied === "token" ? <Check aria-hidden /> : <Copy aria-hidden />}
              복사
            </Button>
          </div>
          <p className="text-muted-foreground">터미널에서 아래 명령을 실행하면 Claude CLI에 연결돼요.</p>
          <div className="flex items-start gap-2">
            <code className="min-w-0 flex-1 break-all rounded bg-card p-2">{command}</code>
            <Button type="button" variant="outline" size="sm" onClick={() => copy(command, "cmd")}>
              {copied === "cmd" ? <Check aria-hidden /> : <Copy aria-hidden />}
              복사
            </Button>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setFresh(null);
              setCopied(null);
            }}
          >
            닫기
          </Button>
        </div>
      )}
    </div>
  );
}
