import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { FileAudio, Mic, Plus } from "lucide-react";
import { meetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { getRuntime } from "@/server/runtime";
import { listProjectsForUser } from "@/server/services/projects";
import { listMeetings, type MeetingListItem } from "@/server/meetings/service";
import { canCreateMapInProject } from "@/server/authz/permissions";
import { featureOffMessage } from "@/lib/features";
import { getFeatures } from "@/server/authz/features";
import { buttonVariants } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty";
import { StatusBadge } from "@/components/meetings/StatusBadge";
import { PendingUploads } from "@/components/meetings/PendingUploads";
import { mmss } from "@/lib/meetings/view";

export const dynamic = "force-dynamic";
export const metadata = { title: "회의" };

const UUID = /^[0-9a-f-]{36}$/i;
const dateFmt = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "long", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" });

export default async function MeetingsPage({ searchParams }: PageProps<"/meetings">) {
  if (!meetingsEnabled()) notFound();
  const me = await requireUser(await headers());
  const rt = getRuntime();
  const sp = await searchParams;
  const want = typeof sp.project === "string" && UUID.test(sp.project) ? sp.project : undefined;
  const projects = await listProjectsForUser(rt.db, me.id);
  const shown = want ? projects.filter((p) => p.id === want) : projects;
  const groups = await Promise.all(shown.map(async (p) => ({ p, meetings: await listMeetings(rt.db, me, p.id) })));
  const canCreate = projects.some((p) => canCreateMapInProject(me.role === "admin", p.myRole));
  // the user's own paid `meeting` bundle gates creating one (opening others' meetings is not gated here)
  const meetingOff = canCreate ? featureOffMessage(await getFeatures(rt.db, me.id), "meeting") : null;
  const device = (m: MeetingListItem) => {
    if (m.status !== "recording") return undefined;
    const e = rt.meetingAudio?.statusEvent({ ...m, speakerMap: {}, deletedAt: null });
    return e?.type === "status" ? e.deviceConnected : undefined;
  };
  const all = groups.flatMap((g) => g.meetings);
  const current = want ? projects.find((p) => p.id === want) : undefined;

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[1.75rem]">회의</h1>
          <p className="mt-1 text-muted-foreground">
            {current ? (
              <>
                <b className="font-semibold text-foreground">{current.isPersonal ? "개인 프로젝트" : current.name}</b>의 회의예요.{" "}
                <Link href="/meetings" className="font-medium text-primary hover:underline">
                  모든 프로젝트 보기
                </Link>
              </>
            ) : (
              "녹음하면 받아쓰기, 회의 보고서, 회의 맵이 만들어져요."
            )}
          </p>
        </div>
        {canCreate && !meetingOff && (
          <Link href={want ? `/meetings/new?project=${want}` : "/meetings/new"} className={buttonVariants()}>
            <Plus aria-hidden />
            새 회의
          </Link>
        )}
        {meetingOff && (
          <div className="flex flex-col items-end gap-1">
            <button type="button" disabled title={meetingOff} aria-describedby="meeting-off" className={buttonVariants()}>
              <Plus aria-hidden />
              새 회의
            </button>
            <p id="meeting-off" data-testid="meeting-off" className="text-sm text-muted-foreground">
              {meetingOff}
            </p>
          </div>
        )}
      </header>

      <PendingUploads meetings={all.map((m) => ({ id: m.id, title: m.title, status: m.status, deviceConnected: device(m) }))} />

      {!all.length ? (
        <EmptyState Icon={Mic} title="아직 회의가 없어요" className="rounded-tile border border-border bg-card">
          {meetingOff ?? (canCreate ? "「새 회의」로 녹음을 시작하거나 녹음 파일을 올려 보세요." : "프로젝트의 소유자나 편집자가 회의를 시작할 수 있어요.")}
        </EmptyState>
      ) : (
        groups
          .filter((g) => g.meetings.length)
          .map(({ p, meetings }) => (
            <section key={p.id} aria-labelledby={`proj-${p.id}`} className="space-y-2">
              <h2 id={`proj-${p.id}`} className="text-base text-muted-foreground">
                {p.isPersonal ? "개인 프로젝트" : p.name}
              </h2>
              <ul className="divide-y divide-border overflow-hidden rounded-tile border border-border bg-card shadow-card">
                {meetings.map((m) => (
                  <li key={m.id}>
                    <Link href={`/meetings/${m.id}`} data-testid="meeting-row" className="flex min-h-16 flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 hover:bg-accent">
                      {m.source === "upload" ? (
                        <FileAudio aria-hidden className="size-5 shrink-0 text-muted-foreground" />
                      ) : (
                        <Mic aria-hidden className="size-5 shrink-0 text-muted-foreground" />
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-semibold">{m.title}</span>
                        <span className="block text-xs text-muted-foreground">
                          {dateFmt.format(m.createdAt)}
                          {m.durationMs > 0 && ` · ${mmss(m.durationMs)}`}
                        </span>
                      </span>
                      <StatusBadge status={m.status} progress={m.progress} error={m.error} source={m.source} />
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ))
      )}
    </div>
  );
}
