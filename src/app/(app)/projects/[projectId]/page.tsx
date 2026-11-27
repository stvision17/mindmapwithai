import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { Map as MapIcon, Settings } from "lucide-react";
import { requireUser } from "@/server/auth/session";
import { getRuntime } from "@/server/runtime";
import { getActiveProject, getProjectRole } from "@/server/services/projects";
import { listMaps } from "@/server/services/maps";
import { buttonVariants } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Panel } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty";
import { MapRow } from "@/components/maps/MapRow";
import { ROLE_LABEL } from "@/lib/format";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f-]{36}$/i;

// Project overview; the full map list views (cards, table, calendar) replace this later.
export default async function ProjectPage({ params }: PageProps<"/projects/[projectId]">) {
  const me = await requireUser(await headers());
  const { projectId } = await params;
  if (!UUID.test(projectId)) notFound();
  const db = getRuntime().db;
  const [p, role] = await Promise.all([getActiveProject(db, projectId), getProjectRole(db, me.id, projectId)]);
  if (!p || (!role && me.role !== "admin")) notFound();
  const maps = await listMaps(db, me.id, { projectId, sort: "updated" });

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-muted-foreground">
            <Link href="/projects" className="inline-flex min-h-11 items-center hover:underline">
              프로젝트
            </Link>
          </p>
          <h1 className="flex flex-wrap items-center gap-2 text-[1.75rem]">
            <span className="truncate">{p.name}</span>
            {role && <Badge tone="primary">{p.isPersonal ? "개인" : ROLE_LABEL[role]}</Badge>}
          </h1>
        </div>
        {role && (
          <Link href={`/projects/${p.id}/settings`} className={buttonVariants({ variant: "outline" })}>
            <Settings aria-hidden />
            {p.isPersonal ? "정보" : "멤버·설정"}
          </Link>
        )}
      </header>
      <Panel title="맵" description={maps.length ? `${maps.length}개` : undefined}>
        {maps.length ? (
          <ul className="-mx-2 divide-y divide-border/70">
            {maps.map((m) => (
              <MapRow key={m.id} m={m} showProject={false} />
            ))}
          </ul>
        ) : (
          <EmptyState Icon={MapIcon} title="이 프로젝트에는 아직 맵이 없어요" />
        )}
      </Panel>
    </div>
  );
}
