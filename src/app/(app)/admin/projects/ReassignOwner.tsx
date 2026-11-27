"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export interface MemberOption {
  userId: string;
  username: string | null;
  role: string;
}

export function ReassignOwner({ projectId, members }: { projectId: string; members: MemberOption[] }) {
  const router = useRouter();
  const [target, setTarget] = useState("");
  const [error, setError] = useState("");

  async function submit() {
    setError("");
    const res = await fetch(`/api/admin/projects/${projectId}/owner`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: target }),
    });
    if (!res.ok) {
      setError(((await res.json().catch(() => null)) as { message?: string } | null)?.message ?? "실패했습니다");
      return;
    }
    router.refresh();
  }

  return (
    <span className="inline-flex items-center gap-1">
      <select aria-label="새 소유자" value={target} onChange={(e) => setTarget(e.target.value)} className="border px-1">
        <option value="">멤버 선택</option>
        {members.map((m) => (
          <option key={m.userId} value={m.userId}>
            {m.username} ({m.role})
          </option>
        ))}
      </select>
      <button type="button" disabled={!target} onClick={submit} className="border px-2">
        소유자로 지정
      </button>
      {error && <span role="alert" className="text-red-600">{error}</span>}
    </span>
  );
}
