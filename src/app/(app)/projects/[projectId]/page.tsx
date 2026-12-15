import Link from "next/link";
import { projectStorage } from "@/server/storage/project";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { Settings } from "lucide-react";
import { requireUser } from "@/server/auth/session";
import { getRuntime } from "@/server/runtime";
import { getActiveProject, getProjectRole } from "@/server/services/projects";
import { listFolders, listMaps } from "@/server/services/maps";
import { loadViewData } from "@/server/mapViewData";
import { canCreateMapInProject } from "@/server/authz/permissions";
import { buttonVariants } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { MapFilterBar } from "@/components/maps/MapFilterBar";
import { filterMaps, filterMeetingRows, parseFilters, tagsOf } from "@/lib/mapFilters";
import { MapListView, ViewSwitch } from "@/components/maps/MapListView";
import { NewItemMenu } from "@/components/maps/NewItemMenu";
import { featureOffMessage } from "@/lib/features";
import { getFeatures } from "@/server/authz/features";
import { ROLE_LABEL } from "@/lib/format";
import { meetingsEnabled } from "@/server/meetings/flag";
import { pendingUploadMeetings, withMeetings } from "@/server/meetings/listing";
import { PendingUploads } from "@/components/meetings/PendingUploads";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f-]{36}$/i;

export default async function ProjectPage({ params, searchParams }: PageProps<"/projects/[projectId]">) {
  const me = await requireUser(await headers());
  const { projectId } = await params;
  if (!UUID.test(projectId)) notFound();
  const db = getRuntime().db;
  const [p, role] = await Promise.all([getActiveProject(db, projectId), getProjectRole(db, me.id, projectId)]);
  if (!p || (!role && me.role !== "admin")) notFound();
  const sp = await searchParams;
  const storage = await projectStorage(db, me, projectId);
  const [everything, folders] = await Promise.all([listMaps(db, me.id, { projectId, sort: "updated" }), listFolders(db, me.id, projectId)]);
  const filters = parseFilters(sp);
  // 🎙 on meeting maps; this project's meetings with no visible map are rows of their own
  const [listed, pending] = await Promise.all([
    withMeetings(db, me.id, filterMaps(everything, filters), { projectId }),
    pendingUploadMeetings(getRuntime(), me, [projectId]),
  ]);
  const maps = listed.maps;
  const meetingOnly = filterMeetingRows(listed.meetingOnly, filters);
  const { view, month, activity } = await loadViewData(db, me.id, sp, new Set(maps.map((m) => m.id)));
  const extra = { tag: filters.tag, fav: filters.fav ? "1" : undefined, folder: filters.folder };
  const basePath = `/projects/${p.id}`;
  const canCreate = canCreateMapInProject(me.role === "admin", role);
  const meeting = { enabled: meetingsEnabled(), offReason: meetingsEnabled() ? featureOffMessage(await getFeatures(db, me.id), "meeting") : null };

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
          {storage?.kind === "google" && (
            <Link
              href={`/projects/${p.id}/settings#storage`}
              className={storage.status === "broken" ? "text-sm text-destructive hover:underline" : "text-sm text-muted-foreground hover:underline"}
            >
              {storage.status === "broken" ? "저장소 연결이 끊겼어요 — 설정에서 다시 연결해 주세요" : `구글 드라이브에 저장 중 · ${storage.ownerNickname}님 계정`}
            </Link>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {role && (
            <Link href={`/projects/${p.id}/settings`} className={buttonVariants({ variant: "outline" })}>
              <Settings aria-hidden />
              {p.isPersonal ? "정보" : "멤버·설정"}
            </Link>
          )}
          {canCreate && <NewItemMenu projects={[{ id: p.id, name: p.name, isPersonal: p.isPersonal }]} lockedProjectId={p.id} meeting={meeting} />}
        </div>
      </header>

      {meetingsEnabled() && <PendingUploads meetings={pending} onlyKnown />}

      {role && (
        <nav aria-label="프로젝트 화면" className="inline-flex rounded-control border border-input bg-card p-0.5">
          <span
            aria-current="page"
            className="inline-flex h-10 min-w-20 items-center justify-center rounded-[calc(var(--control-radius)-2px)] bg-primary-soft px-3 text-sm font-semibold text-primary-soft-foreground pointer-coarse:h-11"
          >
            맵
          </span>
          <Link
            href={`/?project=${p.id}&view=table`}
            className="inline-flex h-10 min-w-20 items-center justify-center rounded-[calc(var(--control-radius)-2px)] px-3 text-sm font-semibold text-muted-foreground hover:bg-accent hover:text-foreground pointer-coarse:h-11"
          >
            일정
          </Link>
        </nav>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">{everything.length || meetingOnly.length
            ? `맵 ${maps.length}개${meetingOnly.length ? ` · 회의 ${meetingOnly.length}개` : ""} · 최근에 고치거나 연 순서`
            : "맵이 아직 없어요"}</p>
        <ViewSwitch view={view} basePath={basePath} month={month} extra={extra} />
      </div>

      <MapFilterBar
        basePath={basePath}
        view={view}
        filters={filters}
        tags={tagsOf(everything)}
        folders={folders.map((f) => ({ id: f.id, name: f.name }))}
        projectId={p.id}
        canCreateFolder={canCreate}
      />

      <MapListView
        view={view}
        maps={maps}
        meetingOnly={meetingOnly}
        meeting={meeting}
        activity={activity}
        month={month}
        basePath={basePath}
        extra={extra}
        folders={canCreate ? { [p.id]: folders.map((f) => ({ id: f.id, name: f.name })) } : undefined}
        showProject={false}
        emptyTitle={everything.length ? "조건에 맞는 맵이 없어요" : "이 프로젝트에는 아직 맵이 없어요"}
        emptyHint={canCreate ? "‘새로 만들기’를 눌러 템플릿으로 바로 시작해 보세요." : undefined}
      />
    </div>
  );
}
