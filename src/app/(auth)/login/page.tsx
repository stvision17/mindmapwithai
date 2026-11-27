"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Field } from "../field";

const MESSAGES: Record<string, string> = {
  ACCOUNT_PENDING: "관리자 승인 대기 중인 계정입니다",
  ACCOUNT_BANNED: "사용이 정지된 계정입니다",
  BANNED_USER: "사용이 정지된 계정입니다", // Better Auth admin plugin's own ban check fires before ours
};

export default function LoginPage() {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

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
      <h1 className="text-xl font-semibold">로그인</h1>
      <form onSubmit={onSubmit} className="space-y-3">
        <Field label="아이디" name="username" autoComplete="username" required />
        <Field label="비밀번호" name="password" type="password" autoComplete="current-password" required />
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        <Button type="submit" disabled={busy} className="w-full">로그인</Button>
      </form>
      <p className="text-sm">
        계정이 없으신가요? <Link href="/signup" className="underline">가입 신청</Link>
      </p>
    </>
  );
}
