"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";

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
    <section className="space-y-4">
      <h1 className="text-xl font-semibold">사용자 관리</h1>
      <div className="flex gap-2 text-sm">
        <select aria-label="상태" value={status} onChange={(e) => setStatus(e.target.value)} className="rounded border px-2 py-1">
          <option value="">전체</option>
          <option value="pending">승인 대기</option>
          <option value="active">활성</option>
        </select>
        <input
          aria-label="검색"
          placeholder="아이디·닉네임 검색"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="rounded border px-2 py-1"
        />
      </div>
      {notice && (
        <p role="status" data-testid="admin-notice" className="rounded bg-neutral-100 p-2 text-sm">
          {notice}
        </p>
      )}
      <table className="w-full text-left text-sm">
        <thead>
          <tr>
            <th>아이디</th>
            <th>닉네임</th>
            <th>상태</th>
            <th>작업</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} data-testid={`user-row-${r.username}`} className="border-t">
              <td>
                {r.username}
                {r.role === "admin" && " (관리자)"}
              </td>
              <td>{r.nickname}</td>
              <td>{r.banned ? "정지" : r.status === "pending" ? "승인 대기" : "활성"}</td>
              <td className="flex flex-wrap gap-2 py-1">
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
                  <Button size="sm" variant="outline" onClick={() => act(r.id, "ban", { banned: !r.banned })}>
                    {r.banned ? "정지 해제" : "정지"}
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
