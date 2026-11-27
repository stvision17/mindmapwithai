"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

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
    <section className="space-y-5">
      <div>
        <h1 className="text-[1.75rem]">설정</h1>
        <p className="mt-1 text-muted-foreground">서비스 전체에 적용되는 값이에요.</p>
      </div>
      <Card className="max-w-xl p-5">
        <form onSubmit={save} className="flex flex-wrap items-end gap-3">
          <label className="min-w-48 flex-1 space-y-1.5">
            <span className="text-sm font-medium">AI 월 사용 한도(회)</span>
            <Input name="aiMonthlyLimit" type="number" min={0} value={limit} onChange={(e) => setLimit(e.target.value)} />
          </label>
          <Button type="submit">저장</Button>
        </form>
        {msg && (
          <p role="status" className="mt-3 text-sm text-muted-foreground">
            {msg}
          </p>
        )}
      </Card>
    </section>
  );
}
