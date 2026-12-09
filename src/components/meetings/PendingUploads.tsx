"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Trash2, UploadCloud } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { DISCARD_CONFIRM, discardPending, pendingMeetingIds } from "@/lib/meetings/discard";
import { pendingBanner, type MeetingStatus } from "@/lib/meetings/view";

/**
 * "보내지 못한 녹음이 있어요" on the meetings list: meetings with recorded chunks left in this browser. 「보내기」
 * opens the meeting (its page sends them); 「버리기」 deletes them here, dropped or conflicting chunks included.
 * A meeting being recorded with a device connected is left out (a resend would take over that recording).
 * `onlyKnown` (a project page given only its own meetings) hides ids not in `meetings`: they belong to other
 * projects, and offering only 버리기 for them would invite throwing away a recording.
 */
export function PendingUploads({
  meetings,
  onlyKnown = false,
}: {
  meetings: { id: string; title: string; status: MeetingStatus; deviceConnected?: boolean }[];
  onlyKnown?: boolean;
}) {
  const [ids, setIds] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void pendingMeetingIds().then((x) => alive && setIds(x));
    return () => {
      alive = false;
    };
  }, []);
  const items = ids ? pendingBanner(ids, meetings).filter((it) => !onlyKnown || it.title !== null) : [];
  if (!items.length) return null;

  async function discard(id: string) {
    if (!confirm(DISCARD_CONFIRM)) return;
    const ok = await discardPending(id).catch(() => false);
    if (!ok) return setError("다른 탭에서 이 회의 녹음을 보내는 중이라 지울 수 없어요");
    setIds((x) => (x ?? []).filter((y) => y !== id));
  }

  return (
    <section data-testid="pending-uploads" aria-labelledby="pending-title" className="rounded-tile border border-destructive/40 bg-destructive-soft/50 p-4">
      <h2 id="pending-title" className="flex items-center gap-2 text-base">
        <UploadCloud aria-hidden className="size-5" />
        보내지 못한 녹음이 있어요
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">이 기기에 남은 녹음이에요. 회의를 열면 서버로 보낼 수 있어요.</p>
      <ul className="mt-3 space-y-2">
        {items.map((it) => (
          <li key={it.id} className="flex flex-wrap items-center gap-2 rounded-control bg-card px-3 py-2">
            <span className="min-w-0 flex-1 truncate font-semibold">{it.title ?? "목록에 없는 회의"}</span>
            {it.title && (
              <Link href={`/meetings/${it.id}`} className={buttonVariants({ size: "sm" })}>
                보내기
              </Link>
            )}
            <Button size="sm" variant="ghost" onClick={() => void discard(it.id)}>
              <Trash2 aria-hidden />
              버리기
            </Button>
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
