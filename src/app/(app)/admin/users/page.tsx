"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Input, Select } from "@/components/ui/input";

interface Row {
  id: string;
  username: string | null;
  nickname: string;
  status: string;
  role: string | null;
  banned: boolean | null;
}

export default function AdminUsersPage() {
  const [rows, setRows] = useState<Row[]>([]);
  const [status, setStatus] = useState("");
  const [query, setQuery] = useState("");
  const [notice, setNotice] = useState("");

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
        <table className="w-full min-w-[36rem] text-left text-sm">
          <thead className="border-b border-border bg-muted/60 text-[0.8125rem] text-muted-foreground">
            <tr>
              <th className="px-4 py-3 font-semibold">아이디</th>
              <th className="px-4 py-3 font-semibold">닉네임</th>
              <th className="px-4 py-3 font-semibold">상태</th>
              <th className="px-4 py-3 font-semibold">작업</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((r) => (
              <tr key={r.id} data-testid={`user-row-${r.username}`}>
                <td className="px-4 py-2 font-medium">
                  {r.username}
                  {r.role === "admin" && <Badge tone="primary" className="ml-2">관리자</Badge>}
                </td>
                <td className="px-4 py-2">{r.nickname}</td>
                <td className="px-4 py-2">
                  <Badge tone={r.banned ? "outline" : r.status === "pending" ? "primary" : "neutral"}>
                    {r.banned ? "정지" : r.status === "pending" ? "승인 대기" : "활성"}
                  </Badge>
                </td>
                <td className="px-4 py-1.5">
                  <div className="flex flex-wrap gap-2">
                    {r.status === "pending" && (
                      <Button size="sm" onClick={() => act(r.id, "approve")}>
                        승인
                      </Button>
                    )}
                    {r.status === "active" && (
                      <Button size="sm" variant="outline" onClick={() => act(r.id, "reset-password")}>
                        비밀번호 초기화
                      </Button>
                    )}
                    {r.status === "active" && r.role !== "admin" && (
                      <Button size="sm" variant={r.banned ? "outline" : "destructive"} onClick={() => act(r.id, "ban", { banned: !r.banned })}>
                        {r.banned ? "정지 해제" : "정지"}
                      </Button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={4} className="px-4 py-8 text-center text-muted-foreground">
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
