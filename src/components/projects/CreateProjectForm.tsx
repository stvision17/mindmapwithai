"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export function CreateProjectForm() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const b = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(b.message ?? "만들지 못했어요");
        return;
      }
      setName("");
      router.push(`/projects/${b.project.id}/settings`);
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <form id="new" onSubmit={submit} className="flex flex-col gap-2 sm:flex-row sm:items-start">
      <label className="min-w-0 flex-1">
        <span className="sr-only">새 프로젝트 이름</span>
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="새 프로젝트 이름 (예: 2분기 기획, 우리 가족 여행)" maxLength={100} required />
      </label>
      <Button type="submit" disabled={busy || !name.trim()}>
        <Plus aria-hidden />
        만들기
      </Button>
      {error && (
        <p role="alert" className="text-sm text-destructive sm:basis-full">
          {error}
        </p>
      )}
    </form>
  );
}
