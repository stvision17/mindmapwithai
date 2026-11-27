"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/input";

interface Profile {
  nickname: string;
  contactEmail: string | null;
  phone: string | null;
}

export function ProfileForm({ profile }: { profile: Profile }) {
  const router = useRouter();
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      const res = await fetch("/api/account/profile", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nickname: f.get("nickname"), contactEmail: f.get("contactEmail"), phone: f.get("phone") }),
      });
      if (!res.ok) {
        setError((await res.json().catch(() => ({}))).message ?? "저장하지 못했어요");
        return;
      }
      setSaved(true);
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} onChange={() => setSaved(false)} className="space-y-4">
      <Field label="닉네임" name="nickname" defaultValue={profile.nickname} required maxLength={40} hint="함께하는 사람들에게 보이는 이름이에요" />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="연락 이메일" name="contactEmail" type="email" defaultValue={profile.contactEmail ?? ""} placeholder="선택" />
        <Field label="전화번호" name="phone" type="tel" defaultValue={profile.phone ?? ""} placeholder="선택" />
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex items-center gap-3">
        <Button type="submit" disabled={busy}>
          저장
        </Button>
        {saved && (
          <span role="status" className="flex items-center gap-1.5 text-sm text-success">
            <Check aria-hidden className="size-4" />
            저장했어요
          </span>
        )}
      </div>
    </form>
  );
}
