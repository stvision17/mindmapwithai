import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { meetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { getRuntime } from "@/server/runtime";
import { listMembers, listProjectsForUser } from "@/server/services/projects";
import { canCreateMapInProject } from "@/server/authz/permissions";
import { featureOffMessage } from "@/lib/features";
import { getFeatures } from "@/server/authz/features";
import { NewMeetingForm } from "@/components/meetings/NewMeetingForm";

export const dynamic = "force-dynamic";
export const metadata = { title: "새 회의" };

export default async function NewMeetingPage({ searchParams }: PageProps<"/meetings/new">) {
  if (!meetingsEnabled()) notFound();
  const me = await requireUser(await headers());
  const db = getRuntime().db;
  const projects = (await listProjectsForUser(db, me.id)).filter((p) => canCreateMapInProject(me.role === "admin", p.myRole));
  const withMembers = await Promise.all(
    projects.map(async (p) => ({
      id: p.id,
      name: p.isPersonal ? "개인 프로젝트" : p.name,
      members: (await listMembers(db, p.id)).map((x) => ({ userId: x.userId, name: x.nickname })),
    })),
  );
  // reachable by URL too: without the paid `meeting` bundle the form is replaced by the notice
  const meetingOff = featureOffMessage(await getFeatures(db, me.id), "meeting");
  const sp = await searchParams;
  const want = typeof sp.project === "string" ? sp.project : undefined;
  // from 새로 만들기: only that start button
  const source = sp.source === "live" || sp.source === "upload" ? sp.source : undefined;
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
      ) : withMembers.length ? (
        <NewMeetingForm
          projects={withMembers}
          defaultProjectId={withMembers.some((p) => p.id === want) ? want : withMembers[0].id}
          me={{ id: me.id, name: me.nickname }}
          source={source}
        />
      ) : (
        <p className="rounded-tile border border-border bg-card p-6 text-center text-muted-foreground">
          회의를 시작할 수 있는 프로젝트가 없어요. 프로젝트의 소유자나 편집자만 회의를 시작할 수 있어요.
        </p>
      )}
    </div>
  );
}
