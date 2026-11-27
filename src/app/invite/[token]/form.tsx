"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Field } from "../../(auth)/field";

export function InviteSignupForm({ token }: { token: string }) {
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/account/signup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: f.get("username"),
          nickname: f.get("nickname"),
          password: f.get("password"),
          contactEmail: f.get("contactEmail") || undefined,
          phone: f.get("phone") || undefined,
          inviteToken: token,
        }),
      });
      if (res.ok) {
        setDone(true);
        return;
      }
      const body = await res.json().catch(() => ({}));
      setError(body.message ?? "가입에 실패했습니다");
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <>
        <h1 className="text-xl font-semibold">가입 완료</h1>
        <p>초대를 통해 가입되었습니다. 바로 로그인할 수 있습니다.</p>
        <Link href="/login" className="text-sm underline">로그인 화면으로</Link>
      </>
    );
  }

  return (
    <>
      <h1 className="text-xl font-semibold">초대받아 가입하기</h1>
      <form onSubmit={onSubmit} className="space-y-3">
        <Field label="아이디 (영문 소문자·숫자·_ 3~20자)" name="username" autoComplete="username" required />
        <Field label="닉네임" name="nickname" required maxLength={40} />
        <Field label="비밀번호 (8자 이상)" name="password" type="password" autoComplete="new-password" minLength={8} required />
        <Field label="연락 이메일 (선택)" name="contactEmail" type="email" />
        <Field label="전화번호 (선택)" name="phone" type="tel" />
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        <Button type="submit" disabled={busy} className="w-full">가입하기</Button>
      </form>
      <p className="text-sm">
        이미 계정이 있으신가요? <Link href="/login" className="underline">로그인</Link>
      </p>
    </>
  );
}
