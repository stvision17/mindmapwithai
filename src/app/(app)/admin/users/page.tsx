"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Input, Select } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { adminRowControls, type FeatureBundle, type Features } from "@/lib/features";

interface Row {
  id: string;
  username: string | null;
  nickname: string;
  status: string;
  role: string | null;
  banned: boolean | null;
  /** Effective paid bundles (a master reads all on). */
  features: Features;
  isMaster: boolean;
}

const BUNDLES: { key: FeatureBundle; label: string }[] = [
  { key: "ai", label: "AI 기능" },
  { key: "search", label: "웹 검색" },
  { key: "meeting", label: "회의" },
  { key: "storage", label: "저장소 연결" },
];

export default function AdminUsersPage() {
  const [rows, setRows] = useState<Row[]>([]);
  const [status, setStatus] = useState("");
  const [query, setQuery] = useState("");
  const [notice, setNotice] = useState("");
  // A non-master admin may not reset a master's password (the server refuses it too), so that button is hidden.
  const [viewerIsMaster, setViewerIsMaster] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    fetch("/api/account/features", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((b: { isMaster?: boolean } | null) => {
        if (alive) setViewerIsMaster(!!b?.isMaster);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const load = useCallback(async () => {
    const p = new URLSearchParams();
    if (status) p.set("status", status);
    if (query.trim()) p.set("query", query.trim());
    const res = await fetch(`/api/admin/users?${p}`);
    if (res.ok) setRows((await res.json()).users);
  }, [status, query]);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(id: string, action: "approve" | "reset-password" | "ban", body?: object) {
    const res = await fetch(`/api/admin/users/${id}/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
    const b = await res.json().catch(() => ({}));
    if (!res.ok) setNotice(b.message ?? "처리하지 못했습니다");
    else if (action === "reset-password") setNotice(`임시 비밀번호: ${b.tempPassword}`);
    else setNotice("처리했습니다");
    await load();
  }

  /** One paid-bundle switch: PUT just that key; the row takes the stored switches from the answer. */
  async function setFeature(r: Row, bundle: FeatureBundle, on: boolean) {
    const key = `${r.id}:${bundle}`;
    setSaving(key);
    try {
      const res = await fetch(`/api/admin/users/${r.id}/features`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ [bundle]: on }),
      });
      const b = (await res.json().catch(() => ({}))) as { features?: Features; message?: string };
      if (!res.ok || !b.features) return setNotice(b.message ?? "권한을 바꾸지 못했어요");
      const features = b.features;
      setRows((rs) => rs.map((x) => (x.id === r.id ? { ...x, features } : x)));
      const label = BUNDLES.find((x) => x.key === bundle)?.label;
      setNotice(`${r.username ?? r.nickname}: ${label} ${on ? "켬" : "끔"}`);
    } catch {
      setNotice("네트워크 오류로 권한을 바꾸지 못했어요");
    } finally {
      setSaving(null);
    }
  }

  return (
    <section className="space-y-5">
      <div>
        <h1 className="text-[1.75rem]">사용자 관리</h1>
        <p className="mt-1 text-muted-foreground">가입 신청을 승인하고, 계정을 관리해요.</p>
      </div>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Select aria-label="상태" value={status} onChange={(e) => setStatus(e.target.value)} className="sm:w-40">
          <option value="">전체</option>
          <option value="pending">승인 대기</option>
          <option value="active">활성</option>
        </Select>
        <Input
          aria-label="검색"
          type="search"
          placeholder="아이디·닉네임 검색"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="sm:max-w-xs"
        />
      </div>
      {notice && (
        <p role="status" data-testid="admin-notice" className="rounded-lg bg-primary-soft px-3 py-2.5 text-sm font-medium text-primary-soft-foreground">
          {notice}
        </p>
      )}
      <Card className="overflow-x-auto">
        <table className="w-full min-w-[56rem] text-left text-sm">
          <thead className="border-b border-border bg-muted/60 text-[0.8125rem] text-muted-foreground">
            <tr>
              <th className="px-4 py-3 font-semibold">아이디</th>
              <th className="px-4 py-3 font-semibold">닉네임</th>
              <th className="px-4 py-3 font-semibold">상태</th>
              <th className="px-4 py-3 font-semibold">유료 기능</th>
              <th className="px-4 py-3 font-semibold">작업</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((r) => {
              const c = adminRowControls(r, viewerIsMaster);
              return (
                <tr key={r.id} data-testid={`user-row-${r.username}`}>
                  <td className="px-4 py-2 font-medium">
                    {r.username}
                    {r.role === "admin" && <Badge tone="primary" className="ml-2">관리자</Badge>}
                    {r.isMaster && <Badge tone="primary" className="ml-2">마스터</Badge>}
                  </td>
                  <td className="px-4 py-2">{r.nickname}</td>
                  <td className="px-4 py-2">
                    <Badge tone={r.banned ? "outline" : r.status === "pending" ? "primary" : "neutral"}>
                      {r.banned ? "정지" : r.status === "pending" ? "승인 대기" : "활성"}
                    </Badge>
                  </td>
                  <td className="px-4 py-1">
                    {c.switches && (
                      <div role="group" aria-label={`${r.username ?? r.nickname} 유료 기능`} className="flex flex-wrap gap-x-1">
                        {BUNDLES.map(({ key, label }) => (
                          <Switch
                            key={key}
                            label={label}
                            checked={c.switchesLocked || !!r.features?.[key]}
                            disabled={c.switchesLocked || saving === `${r.id}:${key}`}
                            title={c.switchesLocked ? "마스터는 항상 모든 기능을 써요" : undefined}
                            onCheckedChange={(on) => void setFeature(r, key, on)}
                          />
                        ))}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-1.5">
                    <div className="flex flex-wrap gap-2">
                      {r.status === "pending" && (
                        <Button size="sm" onClick={() => act(r.id, "approve")}>
                          승인
                        </Button>
                      )}
                      {c.resetPassword && (
                        <Button size="sm" variant="outline" onClick={() => act(r.id, "reset-password")}>
                          비밀번호 초기화
                        </Button>
                      )}
                      {c.ban && (
                        <Button size="sm" variant={r.banned ? "outline" : "destructive"} onClick={() => act(r.id, "ban", { banned: !r.banned })}>
                          {r.banned ? "정지 해제" : "정지"}
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
            {rows.length === 0 && (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-muted-foreground">
                  해당하는 사용자가 없어요
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </Card>
    </section>
  );
}
