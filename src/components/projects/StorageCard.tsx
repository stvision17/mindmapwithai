"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { HardDrive, Server } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button, buttonVariants } from "@/components/ui/button";
import type { ProjectStorage } from "@/server/storage/project";

/**
 * 「저장소」 of a project (spec 2026-12-15-external-storage 4.3, 4.9): where its material originals, saved minutes and
 * node attachments go. Managers switch it; everyone sees where files are and whether the connection works.
 */
export function StorageCard({
  projectId,
  storage,
  googleEnabled,
  connectOff,
  error,
}: {
  projectId: string;
  storage: ProjectStorage;
  googleEnabled: boolean;
  /** Why this person can't connect (no storage bundle), else null. */
  connectOff: string | null;
  error: string | null;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(error ?? "");
  const connectHref = `/api/storage/google/connect?purpose=project&projectId=${encodeURIComponent(projectId)}`;

  async function backToOurs() {
    if (!window.confirm("우리 저장소로 되돌릴까요? 앞으로 올리는 파일부터 우리 서버에 저장되고, 드라이브의 파일은 그대로 받을 수 있어요.")) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/storage`, { method: "DELETE" });
      if (!res.ok) setMsg(((await res.json().catch(() => ({}))) as { message?: string }).message ?? "바꾸지 못했어요");
      else router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card id="storage" className="space-y-3 p-5 text-sm">
      <h2 className="text-base">저장소</h2>
      {storage.kind === "local" ? (
        <p className="flex items-center gap-2">
          <Server aria-hidden className="size-4 text-muted-foreground" />
          <span className="font-semibold">우리 저장소</span>
          <span className="text-muted-foreground">회의 자료 원본·저장한 회의록·노드 첨부가 이 서비스의 서버에 보관돼요</span>
        </p>
      ) : (
        <div className="space-y-1">
          <p className="flex flex-wrap items-center gap-2">
            <HardDrive aria-hidden className="size-4 text-muted-foreground" />
            <span className="font-semibold">구글 드라이브</span>
            <span className="text-muted-foreground">
              {storage.ownerNickname}님 계정{storage.email ? ` (${storage.email})` : ""} · 「STVISION 마인드맵」 폴더
            </span>
          </p>
          {storage.status === "broken" && (
            <p role="alert" className="text-destructive">
              저장소 연결이 끊겼어요 — {storage.ownerNickname}님이 다시 연결하거나 다른 사람이 연결해 주세요. 그동안은 새 파일을 올릴 수 없어요.
            </p>
          )}
        </div>
      )}
      {storage.canManage && googleEnabled && (
        <div className="flex flex-wrap gap-2">
          {connectOff ? (
            <p className="text-muted-foreground">{connectOff}</p>
          ) : (
            <a href={connectHref} className={buttonVariants({ size: "sm", variant: storage.kind === "local" ? "default" : "outline" })}>
              <HardDrive aria-hidden className="size-4" />
              {storage.kind === "local" ? "구글 드라이브로 바꾸기" : storage.status === "broken" ? "다시 연결" : "내 계정으로 다시 연결"}
            </a>
          )}
          {storage.kind === "google" && (
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={backToOurs}>
              우리 저장소로 되돌리기
            </Button>
          )}
        </div>
      )}
      {googleEnabled && (
        <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
          <li>바꾼 뒤에 올리는 파일부터 새 저장소에 저장돼요. 전에 올린 파일은 원래 자리에서 계속 받을 수 있어요.</li>
          <li>녹음은 아직 우리 서버에 보관돼요.</li>
          <li>노드 이미지는 우리 서버에 남아요.</li>
        </ul>
      )}
      {msg && (
        <p role="alert" className="text-destructive">
          {msg}
        </p>
      )}
    </Card>
  );
}
