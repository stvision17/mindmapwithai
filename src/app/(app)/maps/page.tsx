import { headers } from "next/headers";
import { Search } from "lucide-react";
import { requireUser } from "@/server/auth/session";
import { getRuntime } from "@/server/runtime";
import { listProjectsForUser } from "@/server/services/projects";
import { listMaps } from "@/server/services/maps";
import { loadViewData } from "@/server/mapViewData";
import { MapFilterBar } from "@/components/maps/MapFilterBar";
import { filterMaps, filterMeetingRows, parseFilters, tagsOf } from "@/lib/mapFilters";
import { pendingUploadMeetings, withMeetings } from "@/server/meetings/listing";
import { PendingUploads } from "@/components/meetings/PendingUploads";
import { meetingsEnabled } from "@/server/meetings/flag";
import { MapListView, ViewSwitch } from "@/components/maps/MapListView";
import { MapCards } from "@/components/maps/MapCards";
import { MapTable } from "@/components/maps/MapTable";
import { NewItemMenu } from "@/components/maps/NewItemMenu";
import { featureOffMessage } from "@/lib/features";
import { getFeatures } from "@/server/authz/features";
import { fieldClass } from "@/components/ui/input";

export const dynamic = "force-dynamic";
export const metadata = { title: "맵" };

export default async function MapsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const me = await requireUser(await headers());
  const db = getRuntime().db;
  const sp = await searchParams;
  const rawQuery = sp.query;
  const query = (Array.isArray(rawQuery) ? rawQuery[0] : rawQuery)?.trim() ?? "";

  const filters = parseFilters(sp);
  const [projects, everything] = await Promise.all([
    listProjectsForUser(db, me.id),
    listMaps(db, me.id, { sort: "updated", query: query || undefined }),
  ]);
  const mine = new Set(projects.map((p) => p.id));
  // 🎙 on meeting maps; meetings with no visible map are rows of their own (in my projects only)
  const listed = await withMeetings(db, me.id, filterMaps(everything, filters));
  const all = listed.maps;
  const meetingOnly = filterMeetingRows(listed.meetingOnly.filter((r) => mine.has(r.projectId)), filters, query);
  // Admins can see every map; this page is about "my" work plus what was shared with me.
  const own = all.filter((m) => !m.sharedWithMe && mine.has(m.projectId));
  const shared = all.filter((m) => m.sharedWithMe);
  const creatable = projects.filter((p) => me.role === "admin" || p.myRole !== "viewer");
  const { view, month, activity } = await loadViewData(db, me.id, sp, new Set(all.map((m) => m.id)));
  const extra = { query: query || undefined, tag: filters.tag, fav: filters.fav ? "1" : undefined };
  const pending = await pendingUploadMeetings(getRuntime(), me, projects.map((p) => p.id));
  const meeting = { enabled: meetingsEnabled(), offReason: meetingsEnabled() ? featureOffMessage(await getFeatures(db, me.id), "meeting") : null };

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[1.75rem]">맵</h1>
          <p className="mt-1 text-muted-foreground">내 프로젝트의 맵과 공유받은 맵을 한곳에서 봐요.</p>
        </div>
        {creatable.length > 0 && (
          <NewItemMenu
            projects={creatable.map((p) => ({ id: p.id, name: p.name, isPersonal: p.isPersonal }))}
            defaultProjectId={creatable[0].id}
            meeting={meeting}
          />
        )}
      </header>

      {meetingsEnabled() && <PendingUploads meetings={pending} />}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <form action="/maps" role="search" className="relative min-w-0 flex-1 sm:max-w-sm">
          {view !== "cards" && <input type="hidden" name="view" value={view} />}
          {view === "calendar" && <input type="hidden" name="month" value={month} />}
          <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3.5 size-[1.125rem] -translate-y-1/2 text-muted-foreground" />
          <input key={query} type="search" name="query" defaultValue={query} aria-label="맵 제목·태그 찾기" placeholder="제목이나 태그로 찾기" className={`${fieldClass} pl-10`} />
        </form>
        <ViewSwitch view={view} basePath="/maps" month={month} extra={extra} />
      </div>

      <MapFilterBar basePath="/maps" view={view} query={query || undefined} filters={filters} tags={tagsOf(everything)} />

      <section aria-labelledby="own-maps" className="space-y-3">
        <h2 id="own-maps" className="text-lg">
          내 맵
        </h2>
        <MapListView
          view={view}
          maps={own}
          meetingOnly={meetingOnly}
          meeting={meeting}
          activity={activity}
          month={month}
          basePath="/maps"
          extra={extra}
          emptyTitle={query || filters.tag || filters.fav ? "찾는 맵이 없어요" : "아직 맵이 없어요"}
          emptyHint={query || filters.tag || filters.fav ? "검색어나 필터를 바꿔 보세요." : "‘새로 만들기’로 첫 맵을 만들어 보세요."}
        />
      </section>

      {shared.length > 0 && (
        <section aria-labelledby="shared-maps" className="space-y-3">
          <h2 id="shared-maps" className="text-lg">
            공유받은 맵
          </h2>
          {view === "list" ? <MapTable maps={shared} /> : <MapCards maps={shared} />}
        </section>
      )}
    </div>
  );
}
