import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { meetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { getRuntime } from "@/server/runtime";
import { getActiveProject, listMembers, listProjectsForUser } from "@/server/services/projects";
import { canCreateMapInProject } from "@/server/authz/permissions";
import { featureOffMessage } from "@/lib/features";
import { getFeatures } from "@/server/authz/features";
import { NewMeetingForm } from "@/components/meetings/NewMeetingForm";
import { adoptableMaps } from "@/server/meetings/adopt";

export const dynamic = "force-dynamic";
export const metadata = { title: "새 회의" };

const UUID = /^[0-9a-f-]{36}$/i;

export default async function NewMeetingPage({ searchParams }: PageProps<"/meetings/new">) {
  if (!meetingsEnabled()) notFound();
  const me = await requireUser(await headers());
  const db = getRuntime().db;
  const projects = (await listProjectsForUser(db, me.id)).filter((p) => canCreateMapInProject(me.role === "admin", p.myRole));
  const withMembersOf = async (p: { id: string; name: string; isPersonal: boolean }) => ({
    id: p.id,
    name: p.isPersonal ? "개인 프로젝트" : p.name,
    members: (await listMembers(db, p.id)).map((x) => ({ userId: x.userId, name: x.nickname })),
  });
  const withMembers = await Promise.all(projects.map(withMembersOf));
  // reachable by URL too: without the paid `meeting` bundle the form is replaced by the notice
  const meetingOff = featureOffMessage(await getFeatures(db, me.id), "meeting");
  const sp = await searchParams;
  const want = typeof sp.project === "string" ? sp.project : undefined;
  // from 새로 만들기: only that start button
  const source = sp.source === "live" || sp.source === "upload" ? sp.source : undefined;
  // from a project page: that project only, fixed (an admin may start one where they aren't a member, as the API allows)
  let fixed = want ? withMembers.find((p) => p.id === want) : undefined;
  if (want && !fixed && me.role === "admin" && UUID.test(want)) {
    const p = await getActiveProject(db, want);
    if (p) fixed = await withMembersOf(p);
  }
  // the maps a meeting could be started on (음성회의로 전환), only for the projects this form offers
  const choices = await Promise.all(
    (want ? (fixed ? [fixed] : []) : withMembers).map(async (p) => ({ ...p, maps: await adoptableMaps(db, me, p.id) })),
  );
  // from a map row's 음성회의로 전환 (?map=): preselected when it is one of the first project's maps
  const initialMapId = typeof sp.map === "string" && UUID.test(sp.map) ? sp.map : undefined;
  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <header>
        <p className="text-sm font-medium text-muted-foreground">
          <Link href="/maps" className="inline-flex min-h-11 items-center hover:underline">
            맵
          </Link>
        </p>
        <h1 className="text-[1.75rem]">새 회의</h1>
        <p className="mt-1 text-muted-foreground">녹음하면 받아쓰기와 회의 보고서, 회의 맵이 만들어져요.</p>
      </header>
      {meetingOff ? (
        <p data-testid="meeting-off" className="rounded-tile border border-border bg-card p-6 text-center text-muted-foreground">
          {meetingOff}
        </p>
      ) : choices.length ? (
        <NewMeetingForm projects={choices} locked={!!fixed} me={{ id: me.id, name: me.nickname }} source={source} initialMapId={initialMapId} />
      ) : (
        <p data-testid="meeting-no-project" className="rounded-tile border border-border bg-card p-6 text-center text-muted-foreground">
          {want ? "이 프로젝트에서는 회의를 시작할 수 없어요." : "회의를 시작할 수 있는 프로젝트가 없어요."} 프로젝트의 소유자나 편집자만 회의를 시작할 수
          있어요.
        </p>
      )}
    </div>
  );
}
