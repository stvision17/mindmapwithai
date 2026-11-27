"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { useHydrated } from "@/lib/useHydrated";
import { Field } from "../field";

const MESSAGES: Record<string, string> = {
  ACCOUNT_PENDING: "관리자 승인 대기 중인 계정입니다",
  ACCOUNT_BANNED: "사용이 정지된 계정입니다",
  BANNED_USER: "사용이 정지된 계정입니다", // Better Auth admin plugin's own ban check fires before ours
};

export default function LoginPage() {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const hydrated = useHydrated();

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/auth/sign-in/username", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: f.get("username"), password: f.get("password") }),
      });
      if (res.ok) {
        window.location.href = "/"; // full navigation so the proxy re-evaluates the session
        return;
      }
      const body = await res.json().catch(() => ({}));
      setError(MESSAGES[body.code] ?? "아이디 또는 비밀번호가 올바르지 않습니다");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div>
        <h1 className="text-2xl">로그인</h1>
        <p className="mt-1.5 text-muted-foreground">다시 만나서 반가워요.</p>
      </div>
      <form onSubmit={onSubmit} method="post" className="space-y-4">
        <Field label="아이디" name="username" autoComplete="username" required />
        <Field label="비밀번호" name="password" type="password" autoComplete="current-password" required />
        {error && <p role="alert" className="rounded-lg bg-destructive-soft px-3 py-2 text-sm text-destructive">{error}</p>}
        <Button type="submit" disabled={busy || !hydrated} size="lg" className="w-full">로그인</Button>
      </form>
      <p className="text-center text-sm text-muted-foreground">
        계정이 없으신가요? <Link href="/signup" className="font-semibold text-primary hover:underline">가입 신청</Link>
      </p>
    </>
  );
}
