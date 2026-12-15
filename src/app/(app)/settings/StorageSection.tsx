"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { HardDrive, Unlink } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";

export type StorageInfo = { id: string; email: string | null; status: "ok" | "broken" } | null;

/** 「내 저장소」: the user's own Google Drive for 「내 드라이브에서 가져오기 / 내 드라이브에 저장」 (spec 4.4). */
export function StorageSection({ connection, offReason, error }: { connection: StorageInfo; offReason: string | null; error: string | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(error ?? "");

  async function unlink() {
    if (!connection || !window.confirm("구글 드라이브 연결을 끊을까요? 드라이브의 파일은 그대로 남아요. 프로젝트 저장소 연결은 그대로예요. 이 앱의 접근 권한까지 없애려면 구글 계정 설정에서 지워 주세요.")) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/storage/connections/${connection.id}`, { method: "DELETE" });
      if (!res.ok) setMsg(((await res.json().catch(() => ({}))) as { message?: string }).message ?? "연결을 끊지 못했어요");
      else router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div id="storage" className="space-y-3 text-sm">
      <p className="text-muted-foreground">연결하면 회의 자료·노드 첨부를 내 드라이브에서 가져오고, 회의록을 내 드라이브에 저장할 수 있어요.</p>
      {connection ? (
        <div className="flex flex-wrap items-center gap-2">
          <HardDrive aria-hidden className="size-4 text-muted-foreground" />
          <span className="font-semibold">구글 드라이브</span>
          <span className="text-muted-foreground">{connection.email ?? ""}</span>
          {connection.status === "broken" && <span className="text-destructive">연결이 끊겼어요 — 다시 연결해 주세요</span>}
          <span className="ml-auto flex gap-2">
            {connection.status === "broken" && (
              <a href="/api/storage/google/connect?purpose=personal" className={buttonVariants({ size: "sm" })}>
                다시 연결
              </a>
            )}
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={unlink}>
              <Unlink aria-hidden className="size-4" />
              연결 끊기
            </Button>
          </span>
        </div>
      ) : offReason ? (
        <p className="text-muted-foreground">{offReason}</p>
      ) : (
        <a href="/api/storage/google/connect?purpose=personal" className={buttonVariants({ size: "sm" })}>
          <HardDrive aria-hidden className="size-4" />
          구글 드라이브 연결
        </a>
      )}
      {msg && (
        <p role="alert" className="text-destructive">
          {msg}
        </p>
      )}
    </div>
  );
}
