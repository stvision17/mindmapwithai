"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { useHydrated } from "@/lib/useHydrated";
import { Field } from "../field";

export default function ChangePasswordPage() {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const hydrated = useHydrated();

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    if (f.get("next") !== f.get("confirm")) {
      setError("새 비밀번호가 일치하지 않습니다");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/account/change-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ current: f.get("current"), next: f.get("next") }),
      });
      if (res.ok) {
        window.location.href = "/";
        return;
      }
      const body = await res.json().catch(() => ({}));
      setError(body.message ?? "비밀번호를 변경하지 못했습니다");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div>
        <h1 className="text-2xl">비밀번호 변경</h1>
        <p className="mt-1.5 text-muted-foreground">안전을 위해 새 비밀번호를 정해 주세요.</p>
      </div>
      <form onSubmit={onSubmit} method="post" className="space-y-4">
        <Field label="현재 비밀번호" name="current" type="password" autoComplete="current-password" required />
        <Field label="새 비밀번호 (8자 이상)" name="next" type="password" autoComplete="new-password" minLength={8} required />
        <Field label="새 비밀번호 확인" name="confirm" type="password" autoComplete="new-password" minLength={8} required />
        {error && <p role="alert" className="rounded-lg bg-destructive-soft px-3 py-2 text-sm text-destructive">{error}</p>}
        <Button type="submit" disabled={busy || !hydrated} size="lg" className="w-full">변경</Button>
      </form>
    </>
  );
}
