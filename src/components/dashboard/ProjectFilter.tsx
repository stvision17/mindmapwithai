"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Select } from "@/components/ui/input";

/** Picks the project the whole home shows: calendar, table and 최근 맵 (`?project=`; empty = all). */
export function ProjectFilter({ projects, value }: { projects: { id: string; name: string }[]; value: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  return (
    <Select
      aria-label="프로젝트 고르기"
      data-testid="recent-project"
      className="h-9 w-32 text-sm pointer-coarse:h-11"
      value={value}
      onChange={(e) => {
        const p = new URLSearchParams(sp.toString());
        if (e.target.value) p.set("project", e.target.value);
        else p.delete("project");
        const s = p.toString();
        router.replace(s ? `${pathname}?${s}` : pathname, { scroll: false });
      }}
    >
      <option value="">전체 프로젝트</option>
      {projects.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </Select>
  );
}
