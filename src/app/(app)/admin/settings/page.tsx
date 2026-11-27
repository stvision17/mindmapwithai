"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";

export default function AdminSettingsPage() {
  const [limit, setLimit] = useState("");
  const [msg, setMsg] = useState("");

  useEffect(() => {
    fetch("/api/admin/settings")
      .then((r) => r.json())
      .then((b) => setLimit(String(b.aiMonthlyLimit ?? "")));
  }, []);

  async function save(e: FormEvent) {
    e.preventDefault();
    const res = await fetch("/api/admin/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ aiMonthlyLimit: Number(limit) }),
    });
    setMsg(res.ok ? "저장했습니다" : ((await res.json().catch(() => ({}))).message ?? "저장하지 못했습니다"));
  }

  return (
    <section className="space-y-4">
      <h1 className="text-xl font-semibold">설정</h1>
      <form onSubmit={save} className="flex items-end gap-3">
        <label className="space-y-1 text-sm">
          <span>AI 월 사용 한도(회)</span>
          <input
            name="aiMonthlyLimit"
            type="number"
            min={0}
            value={limit}
            onChange={(e) => setLimit(e.target.value)}
            className="block rounded border px-2 py-1"
          />
        </label>
        <Button type="submit">저장</Button>
      </form>
      {msg && <p role="status" className="text-sm">{msg}</p>}
    </section>
  );
}
