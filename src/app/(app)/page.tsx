import Link from "next/link";
import { headers } from "next/headers";
import { FolderPlus, Map as MapIcon, SearchX } from "lucide-react";
import { requireUser } from "@/server/auth/session";
import { getRuntime } from "@/server/runtime";
import { listProjectsForUser } from "@/server/services/projects";
import { listMaps } from "@/server/services/maps";
import { getCalendarEntries } from "@/server/services/schedule";
import { listMeetingsForCalendar } from "@/server/meetings/service";
import { meetingsEnabled } from "@/server/meetings/flag";
import { monthGrid, parseMonth } from "@/lib/calendar";
import { buttonVariants } from "@/components/ui/button";
import { Panel } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty";
import { ProjectCard, projectCards } from "@/components/projects/ProjectCard";
import { MapRow } from "@/components/maps/MapRow";
import { ScheduleCalendar } from "@/components/schedule/ScheduleCalendar";
import { todayLabel } from "@/lib/format";

export const dynamic = "force-dynamic";

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function DashboardPage({ searchParams }: PageProps<"/">) {
  const me = await requireUser(await headers());
  const db = getRuntime().db;
  const sp = await searchParams;
  const q = first(sp.q)?.trim() ?? "";
  const rawMonth = first(sp.month);
  const month = parseMonth(rawMonth);
  const { from, to } = monthGrid(month);

  const [projects, maps, found, entries, meetings] = await Promise.all([
    listProjectsForUser(db, me.id),
    listMaps(db, me.id, { sort: "updated" }),
    q ? listMaps(db, me.id, { sort: "updated", query: q }) : Promise.resolve(null),
    getCalendarEntries(db, me.id, { from, to, includeMapActivity: false }),
    meetingsEnabled() ? listMeetingsForCalendar(db, me.id, from, to) : Promise.resolve(undefined),
  ]);
  // Admins see every map through listMaps; the dashboard is about "my" work.
  const mine = new Set(projects.map((p) => p.id));
  const myMaps = maps.filter((m) => mine.has(m.projectId) || m.sharedWithMe);
  const cards = projectCards(projects, myMaps);
  // Favorites first, then the rest; each by last edit.
  const recent = [...myMaps.filter((m) => m.isFavorite), ...myMaps.filter((m) => !m.isFavorite)].slice(0, 30);
  const monthHref = (mo: string | null) => {
    const p = new URLSearchParams();
    if (q) p.set("q", q);
    if (mo) p.set("month", mo);
    const s = p.toString();
    return s ? `/?${s}` : "/";
  };

  // Wide screens: the page fits the viewport (app top bar 4rem + main padding 4rem); panels scroll inside.
  return (
    <div className="space-y-6 lg:flex lg:h-[calc(100dvh-8rem)] lg:flex-col lg:gap-5 lg:space-y-0">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-sm font-medium text-muted-foreground">{todayLabel()}</p>
          <h1 className="mt-1 text-[1.75rem]">안녕하세요, {me.nickname}님</h1>
          <p className="mt-1 text-muted-foreground">
            프로젝트 <b className="font-semibold text-foreground">{projects.length}</b>개 · 맵{" "}
            <b className="font-semibold text-foreground">{myMaps.length}</b>개를 함께 가꾸고 있어요.
          </p>
        </div>
        <Link href="/projects#new" className={buttonVariants({ variant: "outline" })}>
          <FolderPlus aria-hidden />새 프로젝트
        </Link>
      </header>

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
        <div className="mb-2 flex items-baseline justify-between">
          <h2 id="dash-projects" className="text-lg">
            프로젝트
          </h2>
          <Link href="/projects" className="inline-flex min-h-11 items-center px-1 text-sm font-medium text-primary hover:underline">
            모두 보기
          </Link>
        </div>
        <div className="-mx-1 flex gap-3 overflow-x-auto px-1 pb-2" data-testid="dash-project-row">
          {cards.map((p) => (
            <div key={p.id} className="w-64 shrink-0">
              <ProjectCard p={p} />
            </div>
          ))}
        </div>
      </section>

      <div className="grid gap-6 lg:min-h-0 lg:flex-1 lg:grid-cols-[minmax(0,1fr)_22rem] lg:grid-rows-[minmax(0,1fr)]">
        <div className="lg:min-h-0" data-testid="dash-calendar">
          <ScheduleCalendar month={month} entries={entries} meetings={meetings ?? []} hrefFor={monthHref} fill />
        </div>

        <Panel
          title="최근 맵"
          description="즐겨찾기한 맵이 먼저, 그다음 최근에 고친 순서예요"
          className="lg:flex lg:min-h-0 lg:flex-col"
          bodyClassName="lg:min-h-0 lg:flex-1 lg:overflow-y-auto"
        >
          {recent.length ? (
            <ul className="-mx-2 divide-y divide-border/70" data-testid="recent-maps">
              {recent.map((m) => (
                <MapRow key={m.id} m={m} />
              ))}
            </ul>
          ) : (
            <EmptyState Icon={MapIcon} title="아직 맵이 없어요">
              프로젝트에 들어가 첫 맵을 만들어 보세요.
            </EmptyState>
          )}
        </Panel>
      </div>
    </div>
  );
}
