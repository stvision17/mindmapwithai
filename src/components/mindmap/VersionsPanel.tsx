"use client";

import { useCallback, useEffect, useState } from "react";
import { History, LoaderCircle } from "lucide-react";
import { relativeTime } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { SidePanel } from "./SidePanel";

interface VersionItem {
  id: string;
  label: string | null;
  createdAt: string;
  nickname: string | null;
}

async function errorOf(res: Response): Promise<string> {
  return ((await res.json().catch(() => null)) as { message?: string } | null)?.message ?? "처리하지 못했어요";
}

export function VersionsPanel({ mapId, canEdit, onClose }: { mapId: string; canEdit: boolean; onClose: () => void }) {
  const [versions, setVersions] = useState<VersionItem[] | null>(null);
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [tick, setTick] = useState(0);
  const load = useCallback(() => setTick((t) => t + 1), []);
  useEffect(() => {
    let alive = true;
    fetch(`/api/versions?mapId=${encodeURIComponent(mapId)}`, { cache: "no-store" })
      .then(async (res) => {
        if (!alive) return;
        if (!res.ok) return setError(await errorOf(res));
        const body = (await res.json()) as { versions: VersionItem[] };
        if (alive) setVersions(body.versions);
      })
      .catch(() => alive && setError("연결이 불안정해요"));
    return () => {
      alive = false;
    };
  }, [mapId, tick]);

  const save = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/versions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mapId, label: label.trim() || undefined }),
      });
      if (!res.ok) setError(await errorOf(res));
      else {
        setLabel("");
        setNotice("지금 버전을 저장했어요");
        load();
      }
    } catch {
      setError("연결이 불안정해요");
    }
    setBusy(false);
  };

  const restore = async (v: VersionItem) => {
    const when = relativeTime(new Date(v.createdAt));
    if (!window.confirm(`이 버전(${when}${v.label ? `, ${v.label}` : ""})으로 되돌릴까요?\n지금 내용은 '복원 전 자동 저장'으로 남아요.`)) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/versions/${v.id}/restore`, { method: "POST" });
      if (!res.ok) setError(await errorOf(res));
      else {
        setNotice("이 버전으로 복원했어요");
        load();
      }
    } catch {
      setError("연결이 불안정해요");
    }
    setBusy(false);
  };

  return (
    <SidePanel title="버전 기록" label="versions-panel" onClose={onClose}>
      {canEdit && (
        <form
          className="shrink-0 border-b border-border p-3"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <input
            aria-label="버전 이름 (선택)"
            value={label}
            maxLength={100}
            placeholder="버전 이름 (선택)"
            onChange={(e) => setLabel(e.target.value)}
            className="mb-2 h-11 w-full rounded-control border border-input bg-card px-3 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/35"
          />
          <Button type="submit" disabled={busy} className="w-full">
            지금 버전 저장
          </Button>
        </form>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {(error || notice) && (
          <p role={error ? "alert" : "status"} className={error ? "mb-2 text-xs text-destructive" : "mb-2 text-xs text-success"}>
            {error ?? notice}
          </p>
        )}
        {versions === null ? (
          <p className="inline-flex w-full items-center justify-center gap-2 p-4 text-sm text-muted-foreground">
            <LoaderCircle aria-hidden className="size-4 animate-spin" />
            불러오는 중…
          </p>
        ) : versions.length === 0 ? (
          <p className="p-4 text-center text-sm text-muted-foreground">저장된 버전이 없어요.</p>
        ) : (
          <ul className="flex flex-col gap-2.5">
            {versions.map((v) => (
              <li key={v.id} data-testid="version-item" className="rounded-xl border border-border bg-card p-3">
                <div className="flex items-start gap-2">
                  <History aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold">{v.label || "이름 없는 버전"}</p>
                    <p className="text-xs text-muted-foreground">
                      {new Date(v.createdAt).toLocaleString("ko-KR", {
                        timeZone: "Asia/Seoul",
                        month: "long",
                        day: "numeric",
                        hour: "numeric",
                        minute: "2-digit",
                      })}{" "}
                      · {v.nickname ?? "자동"}
                    </p>
                  </div>
                </div>
                {canEdit && (
                  <Button variant="outline" size="sm" disabled={busy} onClick={() => void restore(v)} className="mt-2 w-full">
                    이 버전으로 복원
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </SidePanel>
  );
}
