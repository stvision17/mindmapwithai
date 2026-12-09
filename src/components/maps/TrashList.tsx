"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { RotateCcw, Trash2 } from "lucide-react";
import { MapGlyph } from "./MapRow";

export interface TrashItem {
  id: string;
  title: string;
  projectId: string;
  projectName: string;
  deletedLabel: string;
  canPurge: boolean;
  /** A meeting was hidden with this map: restoring brings it back too. */
  hasMeeting?: boolean;
}

export function TrashList({ items }: { items: TrashItem[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [confirm, setConfirm] = useState<string | null>(null);
  const [error, setError] = useState("");

  async function act(id: string, kind: "restore" | "purge") {
    setError("");
    const res = await (kind === "restore"
      ? fetch(`/api/maps/${id}/restore`, { method: "POST" })
      : fetch(`/api/maps/${id}/purge`, { method: "POST" })
    ).catch(() => null);
    setConfirm(null);
    if (!res?.ok) {
      // CONFLICT says why (e.g. another project's meeting); others keep the generic text
      const b = res?.status === 409 ? await res.json().catch(() => null) : null;
      setError(b?.message ?? (kind === "restore" ? "복구하지 못했어요" : "영구 삭제하지 못했어요"));
      return;
    }
    start(() => router.refresh());
  }

  return (
    <div>
      {error && (
        <p role="alert" className="mb-3 rounded-lg bg-destructive-soft px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}
      <ul className="divide-y divide-border/70 rounded-xl border border-border bg-card shadow-card">
        {items.map((m) => (
          <li key={m.id} data-testid="trash-item" className="flex flex-wrap items-center gap-3 px-4 py-2">
            <MapGlyph seed={m.projectId} />
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium">{m.title}</p>
              <p className="truncate text-sm text-muted-foreground">
                {m.projectName} · {m.deletedLabel} 삭제
                {m.hasMeeting && <span data-testid="trash-meeting"> · 🎙 회의 포함</span>}
              </p>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={pending}
                onClick={() => act(m.id, "restore")}
                className="inline-flex h-11 cursor-pointer items-center gap-1.5 rounded-control bg-primary-soft px-3.5 text-sm font-semibold text-primary-soft-foreground hover:bg-[color-mix(in_oklab,var(--primary-soft),var(--primary)_10%)] disabled:opacity-50"
              >
                <RotateCcw aria-hidden className="size-4" />
                복구
              </button>
              {m.canPurge &&
                (confirm === m.id ? (
                  <>
                    <button type="button" disabled={pending} onClick={() => act(m.id, "purge")} className="inline-flex h-11 cursor-pointer items-center rounded-control bg-destructive-soft px-3 text-sm font-semibold text-destructive disabled:opacity-50">
                      정말 영구 삭제
                    </button>
                    <button type="button" onClick={() => setConfirm(null)} className="inline-flex h-11 cursor-pointer items-center rounded-control px-2.5 text-sm text-muted-foreground hover:bg-accent">
                      취소
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    aria-label="영구 삭제"
                    title="영구 삭제 (되돌릴 수 없어요)"
                    onClick={() => setConfirm(m.id)}
                    className="grid size-11 cursor-pointer place-items-center rounded-control text-muted-foreground hover:bg-accent hover:text-destructive"
                  >
                    <Trash2 aria-hidden className="size-[1.125rem]" />
                  </button>
                ))}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
