import Link from "next/link";
import { headers } from "next/headers";
import { CalendarDays, FolderPlus, Map as MapIcon, SearchX, Star } from "lucide-react";
import { requireUser } from "@/server/auth/session";
import { getRuntime } from "@/server/runtime";
import { listProjectsForUser } from "@/server/services/projects";
import { listMaps } from "@/server/services/maps";
import { listUpcoming } from "@/server/services/schedule";
import { periodLabel, STATUS_LABEL } from "@/lib/schedule";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Panel } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty";
import { ProjectCard, projectCards } from "@/components/projects/ProjectCard";
import { MapRow } from "@/components/maps/MapRow";
import { todayLabel } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function DashboardPage({ searchParams }: PageProps<"/">) {
  const me = await requireUser(await headers());
  const db = getRuntime().db;
  const raw = (await searchParams).q;
  const q = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? "";

  const [projects, maps, found, upcoming] = await Promise.all([
    listProjectsForUser(db, me.id),
    listMaps(db, me.id, { sort: "updated" }),
    q ? listMaps(db, me.id, { sort: "updated", query: q }) : Promise.resolve(null),
    listUpcoming(db, me.id),
  ]);
  // Admins see every map through listMaps; the dashboard is about "my" work.
  const mine = new Set(projects.map((p) => p.id));
  const myMaps = maps.filter((m) => mine.has(m.projectId) || m.sharedWithMe);
  const cards = projectCards(projects, myMaps);
  const recent = myMaps.slice(0, 6);
  const favorites = myMaps.filter((m) => m.isFavorite).slice(0, 5);

  return (
    <div className="space-y-8">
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
        <Panel title={`‘${q}’ 검색 결과`} description={found.length ? `맵 ${found.length}개를 찾았어요` : undefined}>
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

      <section aria-labelledby="dash-projects">
        <div className="mb-3 flex items-baseline justify-between">
          <h2 id="dash-projects" className="text-lg">
            프로젝트
          </h2>
          <Link href="/projects" className="inline-flex min-h-11 items-center px-1 text-sm font-medium text-primary hover:underline">
            모두 보기
          </Link>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {cards.map((p) => (
            <ProjectCard key={p.id} p={p} />
          ))}
        </div>
      </section>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <Panel title="최근 맵" description="최근에 고친 순서예요">
          {recent.length ? (
            <ul className="-mx-2 divide-y divide-border/70">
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

        <div className="space-y-6">
          <Panel title="다가오는 일정" description="앞으로 2주 안에 있는 일정이에요">
            {upcoming.length ? (
              <>
                <ul className="-mx-2 divide-y divide-border/70" data-testid="upcoming-list">
                  {upcoming.slice(0, 6).map((i) => (
                    <li key={i.id}>
                      <Link
                        href={`/schedule?project=${i.projectId}`}
                        className="flex min-h-12 items-center justify-between gap-3 rounded-lg px-2 py-2 hover:bg-accent"
                      >
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-semibold">{i.title}</span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {periodLabel(i.startDate, i.endDate)} · {i.projectName}
                          </span>
                        </span>
                        <Badge tone={i.status === "in_progress" ? "primary" : "neutral"}>{STATUS_LABEL[i.status]}</Badge>
                      </Link>
                    </li>
                  ))}
                </ul>
                <Link href="/schedule" className="mt-1 inline-flex min-h-11 items-center px-1 text-sm font-medium text-primary hover:underline">
                  일정 모두 보기
                </Link>
              </>
            ) : (
              <EmptyState Icon={CalendarDays} title="다가오는 일정이 없어요" className="py-6">
                일정에 할 일을 넣으면 여기에 모아 보여 드려요.
              </EmptyState>
            )}
          </Panel>
          <Panel title="즐겨찾기">
            {favorites.length ? (
              <ul className="-mx-2">
                {favorites.map((m) => (
                  <MapRow key={m.id} m={m} />
                ))}
              </ul>
            ) : (
              <p className="flex items-center gap-2 py-2 text-sm text-muted-foreground">
                <Star aria-hidden className="size-4" />
                별표한 맵이 여기에 모여요.
              </p>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
