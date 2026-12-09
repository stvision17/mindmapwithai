import Link from "next/link";
import { headers } from "next/headers";
import { CalendarDays, FolderPlus, Map as MapIcon, SearchX, Table2, User } from "lucide-react";
import { cn } from "@/lib/utils";
import { requireUser } from "@/server/auth/session";
import { getRuntime } from "@/server/runtime";
import { listProjectsForUser } from "@/server/services/projects";
import { listMaps } from "@/server/services/maps";
import { getCalendarEntries, listScheduleItems } from "@/server/services/schedule";
import { listMeetingsForCalendar } from "@/server/meetings/service";
import { meetingsEnabled } from "@/server/meetings/flag";
import { withMeetings } from "@/server/meetings/listing";
import { mergeMeetingRows } from "@/lib/mapViews";
import { monthGrid, parseMonth } from "@/lib/calendar";
import { buttonVariants } from "@/components/ui/button";
import { Panel } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty";
import { ProjectCard, projectCards } from "@/components/projects/ProjectCard";
import { MapRow } from "@/components/maps/MapRow";
import { MeetingOnlyRows } from "@/components/maps/MeetingOnlyRows";
import { ScheduleCalendar } from "@/components/schedule/ScheduleCalendar";
import { AddScheduleLink, ScheduleTable, type TableProject } from "@/components/schedule/ScheduleTable";
import { ProjectFilter } from "@/components/dashboard/ProjectFilter";
import { NewItemMenu } from "@/components/maps/NewItemMenu";
import { featureOffMessage } from "@/lib/features";
import { getFeatures } from "@/server/authz/features";

export const dynamic = "force-dynamic";

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function DashboardPage({ searchParams }: PageProps<"/">) {
  const me = await requireUser(await headers());
  const db = getRuntime().db;
  const sp = await searchParams;
  const q = first(sp.q)?.trim() ?? "";
  const rawMonth = first(sp.month);
  const rawProject = first(sp.project);
  const view = first(sp.view) === "table" ? "table" : "calendar";
  const showMaps = first(sp.maps) !== "0";
  const month = parseMonth(rawMonth);
  const { from, to } = monthGrid(month);
  const projects = await listProjectsForUser(db, me.id);
  // only one of my projects filters (unknown, malformed or someone else's id = all), even for admins
  const projectFilter = rawProject && projects.some((p) => p.id === rawProject) ? rawProject : "";
  const projectId = projectFilter || undefined;

  const [maps, found, entries, meetings, items] = await Promise.all([
    listMaps(db, me.id, { sort: "updated" }),
    // search results get the 🎙 badge (and D3's row target) too; meeting-only rows are not searched here
    q ? listMaps(db, me.id, { sort: "updated", query: q }).then(async (f) => (await withMeetings(db, me.id, f)).maps) : Promise.resolve(null),
    view === "calendar" ? getCalendarEntries(db, me.id, { from, to, projectId, includeMapActivity: showMaps }) : Promise.resolve([]),
    view === "calendar" && meetingsEnabled() ? listMeetingsForCalendar(db, me.id, from, to, projectId) : Promise.resolve(undefined),
    view === "table" ? listScheduleItems(db, me.id, { projectId, from: "2000-01-01", to: "2999-12-31" }) : Promise.resolve([]),
  ]);
  // Admins see every map through listMaps; the dashboard is about "my" work.
  const mine = new Set(projects.map((p) => p.id));
  // 🎙 on meeting maps; meetings with no visible map become rows of their own (in my projects only)
  const listed = await withMeetings(db, me.id, maps.filter((m) => mine.has(m.projectId) || m.sharedWithMe), { projectId: projectFilter || undefined });
  const myMaps = listed.maps;
  const meetingOnly = listed.meetingOnly.filter((r) => mine.has(r.projectId));
  // listProjectsForUser: personal first, then most recently edited or opened
  const personal = projects.find((p) => p.isPersonal);
  const creatable = projects.filter((p) => me.role === "admin" || p.myRole !== "viewer");
  const meeting = { enabled: meetingsEnabled(), offReason: meetingsEnabled() ? featureOffMessage(await getFeatures(db, me.id), "meeting") : null };
  const cards = projectCards(projects.filter((p) => !p.isPersonal), myMaps).slice(0, 4);
  // Favorites first, then the rest (meeting-only rows slotted in); each by last edit or my last open (listMaps order).
  const shown = projectFilter ? myMaps.filter((m) => m.projectId === projectFilter) : myMaps;
  const recent = [
    ...shown.filter((m) => m.isFavorite).map((map) => ({ map })),
    ...mergeMeetingRows(shown.filter((m) => !m.isFavorite), meetingOnly),
  ].slice(0, 30);
  // Every home link keeps the other choices (empty or null drops a param).
  const homeHref = (patch: Partial<Record<"q" | "project" | "view" | "month" | "maps", string | null>>) => {
    const cur = { q, project: projectFilter, view: view === "table" ? "table" : "", month: rawMonth ? month : "", maps: showMaps ? "" : "0", ...patch };
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(cur)) if (v) p.set(k, v);
    const s = p.toString();
    return s ? `/?${s}` : "/";
  };
  // 관리표 rights as on the old 일정 page: owners and editors edit and add, viewers only read
  const tableProjects: TableProject[] = projects.map((p) => ({
    id: p.id,
    name: p.isPersonal ? "개인 프로젝트" : p.name,
    canEdit: p.myRole === "owner" || p.myRole === "editor",
    maps: maps.filter((m) => m.projectId === p.id).map((m) => ({ id: m.id, title: m.title })),
  }));
  // a picked project I only view: no create at all (it would land in another project, out of sight)
  const canAddSchedule = projectId ? !!tableProjects.find((p) => p.id === projectId)?.canEdit : tableProjects.some((p) => p.canEdit);
  const tab = (active: boolean) =>
    cn(
      "inline-flex h-10 min-w-16 items-center justify-center gap-1.5 rounded-[calc(var(--control-radius)-2px)] px-3 text-sm font-semibold transition-colors duration-150 pointer-coarse:h-11",
      active ? "bg-primary-soft text-primary-soft-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground",
    );
  // 달력 | 표 and 「+ 일정」: in the calendar's own header (no extra row eats its height), above the table otherwise
  const scheduleBar = (
    <>
      <nav aria-label="일정 보기" className="inline-flex rounded-control border border-input bg-card p-0.5">
        <Link href={homeHref({ view: null })} aria-current={view === "calendar" ? "page" : undefined} className={tab(view === "calendar")}>
          <CalendarDays aria-hidden className="size-4" />
          달력
        </Link>
        <Link href={homeHref({ view: "table" })} aria-current={view === "table" ? "page" : undefined} className={tab(view === "table")}>
          <Table2 aria-hidden className="size-4" />표
        </Link>
      </nav>
      {canAddSchedule && (
        // the table's own add form is the create control; this focuses its title box
        <AddScheduleLink href={`${homeHref({ view: "table" })}#schedule-add`} className={buttonVariants()} />
      )}
    </>
  );

  // Wide screens: the page fits the viewport (app top bar 4rem + main padding 4rem); the calendar
  // shares its height evenly and the recent maps scroll inside their panel.
  return (
    <div className="space-y-6 lg:grid lg:h-[calc(100dvh-8rem)] lg:grid-cols-[minmax(0,1fr)_22rem] lg:grid-rows-[minmax(0,1fr)] lg:gap-6 lg:space-y-0">
      <div className="space-y-5 lg:flex lg:min-h-0 lg:flex-col lg:gap-4 lg:space-y-0">
        {found && (
          <Panel
            title={`‘${q}’ 검색 결과`}
            description={found.length ? `맵 ${found.length}개를 찾았어요` : undefined}
            className="lg:shrink-0"
            bodyClassName="max-h-60 overflow-y-auto"
          >
            {found.length ? (
              <ul className="-mx-2 divide-y divide-border/70">
                {found.slice(0, 20).map((m) => (
                  <MapRow key={m.id} m={m} />
                ))}
              </ul>
            ) : (
              <EmptyState Icon={SearchX} title="찾는 맵이 없어요">
                다른 단어로 검색해 보세요.
              </EmptyState>
            )}
          </Panel>
        )}

        <section aria-labelledby="dash-projects" className="lg:shrink-0">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            {/* the picker filters the whole home: calendar, table and 최근 맵 */}
            <span className="flex items-center gap-2">
              <h2 id="dash-projects" className="text-lg">
                프로젝트
              </h2>
              <ProjectFilter projects={projects.map((p) => ({ id: p.id, name: p.isPersonal ? "개인 프로젝트" : p.name }))} value={projectFilter} />
            </span>
            {/* wraps on phones: four controls don't fit beside the heading at 375px */}
            <span className="flex flex-wrap items-center justify-end gap-1">
              <Link href="/projects" className="inline-flex min-h-11 items-center px-2 text-sm font-medium text-primary hover:underline">
                모두 보기
              </Link>
              {personal && (
                <Link href={`/projects/${personal.id}`} data-testid="dash-personal" className={buttonVariants({ variant: "outline", size: "sm" })}>
                  <User aria-hidden />개인
                </Link>
              )}
              <Link href="/projects#new" className={buttonVariants({ variant: "outline", size: "sm" })}>
                <FolderPlus aria-hidden />새 프로젝트
              </Link>
              {creatable.length > 0 && (
                <NewItemMenu
                  // the dialog seeds its project once: a new pick starts a fresh one
                  key={projectFilter || "all"}
                  projects={creatable.map((p) => ({ id: p.id, name: p.name, isPersonal: p.isPersonal }))}
                  defaultProjectId={(creatable.find((p) => p.id === projectFilter) ?? creatable[0]).id}
                  meeting={meeting}
                  size="sm"
                />
              )}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4" data-testid="dash-project-row">
            {cards.map((p) => (
              <ProjectCard key={p.id} p={p} compact />
            ))}
          </div>
        </section>

        {view === "table" ? (
          // wide screens: the table scrolls inside its panel, the page doesn't
          <section aria-label="일정" className="space-y-2 lg:min-h-0 lg:flex-1 lg:overflow-y-auto" data-testid="dash-table">
            <div className="flex flex-wrap items-center justify-between gap-2">{scheduleBar}</div>
            <ScheduleTable
              // the add form seeds its project once: a new pick starts a fresh one
              key={projectId ?? "all"}
              canAdd={canAddSchedule}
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
          </section>
        ) : (
          <section aria-label="일정" className="lg:min-h-0 lg:flex-1" data-testid="dash-calendar">
            <ScheduleCalendar
              month={month}
              entries={entries}
              meetings={meetings}
              mapActivity={showMaps}
              hrefFor={(mo) => homeHref({ month: mo })}
              fill
              toolbar={
                <>
                  <Link
                    href={homeHref({ maps: showMaps ? "0" : null })}
                    role="switch"
                    aria-checked={showMaps}
                    className="inline-flex h-11 items-center gap-2 rounded-control border border-input bg-card px-3 text-sm font-semibold hover:bg-accent"
                  >
                    <span aria-hidden className={cn("relative h-5 w-9 rounded-full transition-colors", showMaps ? "bg-primary" : "bg-muted-foreground/40")}>
                      <span className={cn("absolute top-0.5 size-4 rounded-full bg-white shadow transition-[left]", showMaps ? "left-[1.125rem]" : "left-0.5")} />
                    </span>
                    맵 기록 보기
                  </Link>
                  {scheduleBar}
                </>
              }
            />
          </section>
        )}
      </div>

      <Panel
        title="최근 맵"
        description="즐겨찾기 먼저, 그다음 최근 순"
        action={
          <Link href="/maps" className="inline-flex min-h-11 shrink-0 items-center px-1.5 text-sm font-medium text-primary hover:underline">
            모두 보기
          </Link>
        }
        className="lg:flex lg:min-h-0 lg:flex-col"
        bodyClassName="lg:min-h-0 lg:flex-1 lg:overflow-hidden"
      >
        {recent.length ? (
          // No scrolling: wide screens show as many whole rows as fit (extra rows collapse to 0); narrow ones show 8.
          <ul
            className="-mx-2 divide-y divide-border/70 max-lg:[&>li:nth-child(n+9)]:hidden lg:grid lg:h-full lg:auto-rows-[0] lg:[&>li]:overflow-hidden lg:grid-rows-[repeat(auto-fill,4.25rem)] lg:overflow-hidden"
            data-testid="recent-maps"
          >
            {recent.map((x) =>
              "map" in x ? <MapRow key={x.map.id} m={x.map} /> : <MeetingOnlyRows key={x.meeting.id} rows={[x.meeting]} view="rows" />,
            )}
          </ul>
        ) : (
          <EmptyState Icon={MapIcon} title="아직 맵이 없어요">
            프로젝트에 들어가 첫 맵을 만들어 보세요.
          </EmptyState>
        )}
      </Panel>
    </div>
  );
}
