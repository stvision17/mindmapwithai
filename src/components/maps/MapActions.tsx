"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, useTransition } from "react";
import { Mic, Star, Tag, Trash2, X } from "lucide-react";
import { Select } from "@/components/ui/input";
import { fieldClass } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { canDeleteMap } from "@/lib/mapViews";

const iconBtn =
  "grid size-11 shrink-0 cursor-pointer place-items-center rounded-control text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/35 focus-visible:outline-none disabled:opacity-50";

/** 음성회의로 전환 for one map row: a link, the reason it can't be used, or no button. */
export type MeetingStart = { href: string } | { off: string } | null;

/** The meeting state the list pages compute for 새로 만들기 (NewItemMenu). */
export type MeetingAvailability = { enabled: boolean; offReason: string | null };

/**
 * No button on a map that has a meeting or whose project the viewer can't start meetings in (only project
 * owners/editors and admins may: the same rule as moving the map to the trash); the reason when meetings are off.
 */
export function meetingStartFor(m: { id: string; projectId: string; access: string; sharedWithMe: boolean; meeting?: unknown }, meeting?: MeetingAvailability): MeetingStart {
  if (!meeting?.enabled || m.meeting || !canDeleteMap(m)) return null;
  if (meeting.offReason) return { off: meeting.offReason };
  return { href: `/meetings/new?project=${encodeURIComponent(m.projectId)}&map=${encodeURIComponent(m.id)}` };
}

/** Favorite toggle and two-step "move to trash" for one map. */
export function MapActions({
  mapId,
  isFavorite,
  canDelete,
  className,
  tags = [],
  folderId = null,
  folders = null,
  canEditTags = false,
  withMeeting = false,
  meetingStart = null,
}: {
  mapId: string;
  isFavorite: boolean;
  canDelete: boolean;
  className?: string;
  tags?: string[];
  folderId?: string | null;
  /** Folders of the map's project when the viewer may move it; null hides the folder picker. */
  folders?: { id: string; name: string }[] | null;
  canEditTags?: boolean;
  /** The map carries a 🎙 meeting: the confirm says it goes to the trash too. */
  withMeeting?: boolean;
  meetingStart?: MeetingStart;
}) {
  const router = useRouter();
  const [fav, setFav] = useState(isFavorite);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");
  const [pending, start] = useTransition();

  // An unconfirmed delete disarms itself.
  useEffect(() => {
    if (!confirming) return;
    const t = setTimeout(() => setConfirming(false), 6000);
    return () => clearTimeout(t);
  }, [confirming]);

  async function toggleFavorite() {
    const next = !fav;
    setFav(next);
    setError("");
    const res = await fetch(`/api/maps/${mapId}/favorite`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ on: next }),
    }).catch(() => null);
    if (!res?.ok) {
      setFav(!next);
      setError("즐겨찾기를 바꾸지 못했어요");
      return;
    }
    start(() => router.refresh());
  }

  async function remove() {
    setError("");
    const res = await fetch(`/api/maps/${mapId}`, { method: "DELETE" }).catch(() => null);
    if (!res?.ok) {
      setConfirming(false);
      // CONFLICT says why (a recording meeting's map); others keep the generic text
      const b = res?.status === 409 ? await res.json().catch(() => null) : null;
      setError(b?.message ?? "삭제하지 못했어요. 권한을 확인해 주세요");
      return;
    }
    start(() => router.refresh());
  }

  return (
    <div className={cn("flex items-center", className)}>
      {error && (
        <span role="alert" className="mr-1 max-w-40 text-xs text-destructive">
          {error}
        </span>
      )}
      <button
        type="button"
        aria-label="즐겨찾기"
        aria-pressed={fav}
        title={fav ? "즐겨찾기 해제" : "즐겨찾기에 추가"}
        onClick={toggleFavorite}
        disabled={pending}
        className={iconBtn}
      >
        <Star aria-hidden className={cn("size-[1.125rem]", fav && "fill-star text-star")} />
      </button>
      {meetingStart &&
        ("href" in meetingStart ? (
          <Link href={meetingStart.href} aria-label="음성회의로 전환" title="음성회의로 전환" className={iconBtn}>
            <Mic aria-hidden className="size-[1.125rem]" />
          </Link>
        ) : (
          // looks off but stays clickable so a tap (no hover title on touch) shows why
          <button type="button" aria-label="음성회의로 전환" aria-disabled title={meetingStart.off} onClick={() => setError(meetingStart.off)} className={cn(iconBtn, "opacity-50")}>
            <Mic aria-hidden className="size-[1.125rem]" />
          </button>
        ))}
      {(canEditTags || folders) && <EditDialog mapId={mapId} tags={tags} folderId={folderId} folders={folders} canEditTags={canEditTags} />}
      {canDelete &&
        (confirming ? (
          <span className="flex items-center gap-1">
            {withMeeting && (
              <span data-testid="delete-with-meeting" className="max-w-32 text-xs text-muted-foreground">
                회의도 함께 휴지통으로 가요
              </span>
            )}
            <button
              type="button"
              onClick={remove}
              disabled={pending}
              className="inline-flex h-11 cursor-pointer items-center rounded-control bg-destructive-soft px-3 text-sm font-semibold text-destructive hover:bg-[color-mix(in_oklab,var(--destructive-soft),var(--destructive)_12%)] disabled:opacity-50"
            >
              정말 삭제
            </button>
            <button type="button" onClick={() => setConfirming(false)} className="inline-flex h-11 cursor-pointer items-center rounded-control px-2.5 text-sm text-muted-foreground hover:bg-accent">
              취소
            </button>
          </span>
        ) : (
          <button type="button" aria-label="삭제" title="휴지통으로 보내기" onClick={() => setConfirming(true)} className={iconBtn}>
            <Trash2 aria-hidden className="size-[1.125rem]" />
          </button>
        ))}
    </div>
  );
}

function EditDialog({
  mapId,
  tags,
  folderId,
  folders,
  canEditTags,
}: {
  mapId: string;
  tags: string[];
  folderId: string | null;
  folders: { id: string; name: string }[] | null;
  canEditTags: boolean;
}) {
  const router = useRouter();
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [text, setText] = useState(tags.join(", "));
  const [folder, setFolder] = useState(folderId ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    const body: Record<string, unknown> = {};
    if (canEditTags) body.tags = text.split(/[,\n]/).map((t) => t.trim().replace(/^#/, "")).filter(Boolean);
    if (folders) body.folderId = folder || null;
    const res = await fetch(`/api/maps/${mapId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }).catch(() => null);
    setBusy(false);
    if (!res?.ok) {
      setError((await res?.json().catch(() => null))?.message ?? "저장하지 못했어요");
      return;
    }
    ref.current?.close();
    router.refresh();
  }

  return (
    <>
      <button
        type="button"
        aria-label="태그·폴더 편집"
        title="태그·폴더 편집"
        onClick={() => {
          setText(tags.join(", "));
          setFolder(folderId ?? "");
          setError("");
          ref.current?.showModal();
        }}
        className={iconBtn}
      >
        <Tag aria-hidden className="size-[1.125rem]" />
      </button>
      <dialog
        ref={ref}
        aria-labelledby={id}
        onClick={(e) => e.target === ref.current && ref.current?.close()}
        className="m-auto w-[min(26rem,calc(100vw-2rem))] rounded-xl border border-border bg-card p-0 text-card-foreground shadow-raised backdrop:bg-foreground/35"
      >
        <form onSubmit={save} className="space-y-4 p-5">
          <div className="flex items-center justify-between">
            <h2 id={id} className="text-lg">
              태그·폴더 편집
            </h2>
            <button type="button" aria-label="닫기" onClick={() => ref.current?.close()} className={iconBtn}>
              <X aria-hidden className="size-5" />
            </button>
          </div>
          {canEditTags && (
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">태그</span>
              <input className={fieldClass} value={text} onChange={(e) => setText(e.target.value)} placeholder="예: 기획, 급함" />
              <span className="block text-[0.8125rem] text-muted-foreground">쉼표로 구분해요. 태그는 20개까지예요.</span>
            </label>
          )}
          {folders && (
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">폴더</span>
              <Select value={folder} onChange={(e) => setFolder(e.target.value)}>
                <option value="">폴더 없음</option>
                {folders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </Select>
            </label>
          )}
          {error && (
            <p role="alert" className="rounded-lg bg-destructive-soft px-3 py-2 text-sm text-destructive">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => ref.current?.close()} className="inline-flex h-11 cursor-pointer items-center rounded-control border border-input px-4 text-sm font-semibold hover:bg-accent">
              취소
            </button>
            <button type="submit" disabled={busy} className="inline-flex h-11 cursor-pointer items-center rounded-control bg-primary px-4 text-sm font-semibold text-primary-foreground disabled:opacity-50">
              저장
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}
