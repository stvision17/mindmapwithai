import Link from "next/link";
import { headers } from "next/headers";
import { CalendarDays, Table2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { requireUser } from "@/server/auth/session";
import { getRuntime } from "@/server/runtime";
import { listProjectsForUser } from "@/server/services/projects";
import { listMaps } from "@/server/services/maps";
import { getCalendarEntries, listScheduleItems } from "@/server/services/schedule";
import { monthGrid, parseMonth } from "@/lib/calendar";
import { ScheduleTable, type TableProject } from "@/components/schedule/ScheduleTable";
import { ScheduleCalendar } from "@/components/schedule/ScheduleCalendar";

export const metadata = { title: "일정" };
export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f-]{36}$/i;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

function href(p: { view: "table" | "calendar"; month?: string; maps: boolean; project?: string }) {
  const sp = new URLSearchParams();
  if (p.project) sp.set("project", p.project);
  if (p.view === "calendar") {
    sp.set("view", "calendar");
    if (p.month) sp.set("month", p.month);
    if (!p.maps) sp.set("maps", "0");
  }
  const s = sp.toString();
  return s ? `/schedule?${s}` : "/schedule";
}

export default async function SchedulePage({ searchParams }: PageProps<"/schedule">) {
  const me = await requireUser(await headers());
  const db = getRuntime().db;
  const sp = await searchParams;
  const view = first(sp.view) === "calendar" ? "calendar" : "table";
  const rawMonth = first(sp.month);
  const month = parseMonth(rawMonth);
  const showMaps = first(sp.maps) !== "0";
  const rawProject = first(sp.project);
  const projectId = rawProject && UUID.test(rawProject) ? rawProject : undefined;

  const projects = await listProjectsForUser(db, me.id);
  const current = projectId ? projects.find((p) => p.id === projectId) : undefined;
  const link = (v: "table" | "calendar") => href({ view: v, month: rawMonth ? month : undefined, maps: showMaps, project: projectId });

  let body: React.ReactNode;
  if (view === "calendar") {
    const { from, to } = monthGrid(month);
    const entries = await getCalendarEntries(db, me.id, { from, to, projectId, includeMapActivity: showMaps });
    body = (
      <ScheduleCalendar
        month={month}
        entries={entries}
        hrefFor={(mo) => href({ view: "calendar", month: mo ?? undefined, maps: showMaps, project: projectId })}
        toolbar={
          <Link
            href={href({ view: "calendar", month: rawMonth ? month : undefined, maps: !showMaps, project: projectId })}
            role="switch"
            aria-checked={showMaps}
            className="inline-flex h-11 items-center gap-2 rounded-control border border-input bg-card px-3 text-sm font-semibold hover:bg-accent"
          >
            <span aria-hidden className={cn("relative h-5 w-9 rounded-full transition-colors", showMaps ? "bg-primary" : "bg-muted-foreground/40")}>
              <span className={cn("absolute top-0.5 size-4 rounded-full bg-white shadow transition-[left]", showMaps ? "left-[1.125rem]" : "left-0.5")} />
            </span>
            맵 기록 보기
          </Link>
        }
      />
    );
  } else {
    const [items, maps] = await Promise.all([
      listScheduleItems(db, me.id, { projectId, from: "2000-01-01", to: "2999-12-31" }),
      listMaps(db, me.id, { sort: "updated" }),
    ]);
    const tableProjects: TableProject[] = projects.map((p) => ({
      id: p.id,
      name: p.isPersonal ? "개인 프로젝트" : p.name,
      canEdit: p.myRole === "owner" || p.myRole === "editor",
      maps: maps.filter((m) => m.projectId === p.id).map((m) => ({ id: m.id, title: m.title })),
    }));
    body = (
      <ScheduleTable
        defaultProjectId={projectId}
        projects={tableProjects}
        items={items.map((i) => ({
          id: i.id,
          projectId: i.projectId,
          projectName: i.projectName,
          title: i.title,
          startDate: i.startDate,
          endDate: i.endDate,
          assignee: i.assignee,
          status: i.status,
          mapId: i.mapId,
          mapTitle: i.mapTitle,
          memo: i.memo,
        }))}
      />
    );
  }

  const tab = (active: boolean) =>
    cn(
      "inline-flex h-10 min-w-24 items-center justify-center gap-1.5 rounded-[calc(var(--control-radius)-2px)] px-3 text-sm font-semibold transition-colors duration-150 pointer-coarse:h-11",
      active ? "bg-primary-soft text-primary-soft-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground",
    );

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[1.75rem]">일정</h1>
          <p className="mt-1 text-muted-foreground">
            {current ? (
              <>
                <b className="font-semibold text-foreground">{current.isPersonal ? "개인 프로젝트" : current.name}</b>의 할 일과 마감일이에요.{" "}
                <Link href={href({ view, month: rawMonth ? month : undefined, maps: showMaps })} className="font-medium text-primary hover:underline">
                  모든 프로젝트 보기
                </Link>
              </>
            ) : (
              "프로젝트의 할 일과 마감일을 한곳에서 봐요."
            )}
          </p>
        </div>
        <nav aria-label="일정 보기" className="inline-flex rounded-control border border-input bg-card p-0.5">
          <Link href={link("table")} aria-current={view === "table" ? "page" : undefined} className={tab(view === "table")}>
            <Table2 aria-hidden className="size-4" />
            관리표
          </Link>
          <Link href={link("calendar")} aria-current={view === "calendar" ? "page" : undefined} className={tab(view === "calendar")}>
            <CalendarDays aria-hidden className="size-4" />
            달력
          </Link>
        </nav>
      </header>
      {body}
    </div>
  );
}
