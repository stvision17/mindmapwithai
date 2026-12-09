import Link from "next/link";
import { headers } from "next/headers";
import { FolderPlus, Map as MapIcon, SearchX, User } from "lucide-react";
import { requireUser } from "@/server/auth/session";
import { getRuntime } from "@/server/runtime";
import { listProjectsForUser } from "@/server/services/projects";
import { listMaps } from "@/server/services/maps";
import { getCalendarEntries } from "@/server/services/schedule";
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
  const projectFilter = first(sp.project) ?? "";
  const month = parseMonth(rawMonth);
  const { from, to } = monthGrid(month);

  const [projects, maps, found, entries, meetings] = await Promise.all([
    listProjectsForUser(db, me.id),
    listMaps(db, me.id, { sort: "updated" }),
    // search results get the 🎙 badge (and D3's row target) too; meeting-only rows are not searched here
    q ? listMaps(db, me.id, { sort: "updated", query: q }).then(async (f) => (await withMeetings(db, me.id, f)).maps) : Promise.resolve(null),
    getCalendarEntries(db, me.id, { from, to, includeMapActivity: false }),
    meetingsEnabled() ? listMeetingsForCalendar(db, me.id, from, to) : Promise.resolve(undefined),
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
  const monthHref = (mo: string | null) => {
    const p = new URLSearchParams();
    if (q) p.set("q", q);
    if (projectFilter) p.set("project", projectFilter);
    if (mo) p.set("month", mo);
    const s = p.toString();
    return s ? `/?${s}` : "/";
  };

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
            <h2 id="dash-projects" className="text-lg">
              프로젝트
            </h2>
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
                  projects={creatable.map((p) => ({ id: p.id, name: p.name, isPersonal: p.isPersonal }))}
                  defaultProjectId={creatable[0].id}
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

        <div className="lg:min-h-0 lg:flex-1" data-testid="dash-calendar">
          <ScheduleCalendar month={month} entries={entries} meetings={meetings ?? []} hrefFor={monthHref} fill />
        </div>
      </div>

      <Panel
        title="최근 맵"
        description="즐겨찾기 먼저, 그다음 최근 순"
        action={
          <span className="flex shrink-0 items-center gap-1">
            <Link href="/maps" className="inline-flex min-h-11 items-center px-1.5 text-sm font-medium text-primary hover:underline">
              모두 보기
            </Link>
            <ProjectFilter projects={projects.map((p) => ({ id: p.id, name: p.name }))} value={projectFilter} />
          </span>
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
