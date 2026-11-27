"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { FolderPlus } from "lucide-react";
import { fieldClass } from "@/components/ui/input";

export function NewFolderButton({ projectId }: { projectId: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    const res = await fetch("/api/folders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId, name }),
    }).catch(() => null);
    setBusy(false);
    if (!res?.ok) {
      setError((await res?.json().catch(() => null))?.message ?? "폴더를 만들지 못했어요");
      return;
    }
    setName("");
    setOpen(false);
    router.refresh();
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex h-10 cursor-pointer items-center gap-1.5 rounded-full border border-dashed border-input px-3.5 text-sm font-medium text-muted-foreground hover:bg-accent hover:text-foreground pointer-coarse:h-11"
      >
        <FolderPlus aria-hidden className="size-4" />새 폴더
      </button>
    );
  }
  return (
    <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
      <input
        aria-label="폴더 이름"
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        maxLength={100}
        required
        placeholder="폴더 이름"
        className={`${fieldClass} w-44`}
      />
      <button type="submit" disabled={busy || !name.trim()} className="inline-flex h-11 cursor-pointer items-center rounded-control bg-primary px-4 text-sm font-semibold text-primary-foreground disabled:opacity-50">
        폴더 만들기
      </button>
      <button type="button" onClick={() => setOpen(false)} className="inline-flex h-11 cursor-pointer items-center rounded-control px-3 text-sm text-muted-foreground hover:bg-accent">
        취소
      </button>
      {error && (
        <span role="alert" className="text-sm text-destructive">
          {error}
        </span>
      )}
    </form>
  );
}
