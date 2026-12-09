import Link from "next/link";
import { ChevronRight, User, Users } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { branchFor } from "@/lib/branch";
import { relativeTime, ROLE_LABEL } from "@/lib/format";
import type { ProjectRole } from "@/server/services/projects";

export interface ProjectCardData {
  id: string;
  name: string;
  isPersonal: boolean;
  myRole: ProjectRole;
  mapCount: number;
  lastActive: Date | null;
}

export function ProjectCard({ p, compact = false }: { p: ProjectCardData; compact?: boolean }) {
  const hue = p.isPersonal ? "var(--primary)" : `var(--branch-${branchFor(p.id)})`;
  const Icon = p.isPersonal ? User : Users;
  if (compact) {
    // One line: icon, name, map count (the dashboard strip).
    return (
      <Link
        href={`/projects/${p.id}`}
        data-testid="project-card"
        title={`${p.name} · ${p.isPersonal ? "나만 보는 공간" : ROLE_LABEL[p.myRole]}`}
        className="relative flex h-14 items-center gap-2.5 overflow-hidden rounded-xl border border-border bg-card pr-3 pl-3.5 shadow-card transition-[box-shadow,border-color] duration-200 hover:border-input hover:shadow-raised"
      >
        <span aria-hidden className="absolute inset-y-0 left-0 w-1" style={{ background: hue }} />
        <span
          aria-hidden
          className="grid size-8 shrink-0 place-items-center rounded-tile"
          style={{ background: `color-mix(in oklab, ${hue} 14%, var(--card))`, color: `color-mix(in oklab, ${hue}, black 30%)` }}
        >
          <Icon className="size-4" />
        </span>
        <span className="min-w-0 flex-1 truncate text-sm font-semibold">{p.name}</span>
        <Badge tone={p.mapCount ? "primary" : "neutral"}>맵 {p.mapCount}</Badge>
      </Link>
    );
  }
  return (
    <Link
      href={`/projects/${p.id}`}
      data-testid="project-card"
      className="group relative flex min-h-32 flex-col overflow-hidden rounded-xl border border-border bg-card p-4 shadow-card transition-[box-shadow,transform,border-color] duration-200 hover:-translate-y-0.5 hover:border-input hover:shadow-raised"
    >
      <span aria-hidden className="absolute inset-x-0 top-0 h-(--stripe)" style={{ background: hue }} />
      <span className="flex items-start gap-3">
        <span
          aria-hidden
          className="grid size-10 shrink-0 place-items-center rounded-tile"
          style={{ background: `color-mix(in oklab, ${hue} 14%, var(--card))`, color: `color-mix(in oklab, ${hue}, black 30%)` }}
        >
          <Icon className="size-5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 font-semibold">{p.name}</span>
          <span className="mt-0.5 block text-sm text-muted-foreground">
            {p.isPersonal ? "나만 보는 공간" : ROLE_LABEL[p.myRole]}
          </span>
        </span>
        <ChevronRight aria-hidden className="mt-1 size-4 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
      </span>
      <span className="mt-auto flex items-center justify-between pt-4 text-sm text-muted-foreground">
        <Badge tone={p.mapCount ? "primary" : "neutral"}>맵 {p.mapCount}개</Badge>
        <span>{p.lastActive ? relativeTime(p.lastActive) : "아직 비어 있어요"}</span>
      </span>
    </Link>
  );
}

/** Groups map rows into per-project counts / last activity. */
export function projectCards(
  projects: { id: string; name: string; isPersonal: boolean; myRole: ProjectRole; createdAt: Date }[],
  maps: { projectId: string; updatedAt: Date }[],
): ProjectCardData[] {
  const stats = new Map<string, { n: number; last: Date }>();
  for (const m of maps) {
    const s = stats.get(m.projectId);
    if (!s) stats.set(m.projectId, { n: 1, last: m.updatedAt });
    else {
      s.n++;
      if (m.updatedAt > s.last) s.last = m.updatedAt;
    }
  }
  return projects.map((p) => ({
    id: p.id,
    name: p.name,
    isPersonal: p.isPersonal,
    myRole: p.myRole,
    mapCount: stats.get(p.id)?.n ?? 0,
    lastActive: stats.get(p.id)?.last ?? null,
  }));
}
