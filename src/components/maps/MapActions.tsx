"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { Star, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";

const iconBtn =
  "grid size-11 shrink-0 cursor-pointer place-items-center rounded-control text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/35 focus-visible:outline-none disabled:opacity-50";

/** Favorite toggle and two-step "move to trash" for one map. */
export function MapActions({
  mapId,
  isFavorite,
  canDelete,
  className,
}: {
  mapId: string;
  isFavorite: boolean;
  canDelete: boolean;
  className?: string;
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
      setError("삭제하지 못했어요. 권한을 확인해 주세요");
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
      {canDelete &&
        (confirming ? (
          <span className="flex items-center gap-1">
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
