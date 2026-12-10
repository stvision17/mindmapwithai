import { headers } from "next/headers";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { meetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { getRuntime } from "@/server/runtime";
import { AppError } from "@/server/errors";
import { getMeetingDetail, meetingSettings, trashableMapId } from "@/server/meetings/service";
import { getActiveProject, getProjectRole } from "@/server/services/projects";
import { MeetingView, type MeetingDetailDto } from "@/components/meetings/MeetingView";
import type { LiveStatus } from "@/lib/meetings/view";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "회의" };

export default async function MeetingPage({ params }: PageProps<"/meetings/[id]">) {
  if (!meetingsEnabled()) notFound();
  const me = await requireUser(await headers());
  const { id } = await params;
  const rt = getRuntime();
  let detail: Awaited<ReturnType<typeof getMeetingDetail>>;
  try {
    detail = await getMeetingDetail(rt.db, me, id);
  } catch (e) {
    if (e instanceof AppError && e.code === "NOT_FOUND") notFound();
    throw e;
  }
  const m = detail.meeting;
  const [project, role, settings, trashMapId] = await Promise.all([
    getActiveProject(rt.db, m.projectId),
    getProjectRole(rt.db, me.id, m.projectId),
    meetingSettings(rt.db),
    detail.access === "manage" ? trashableMapId(rt.db, me, id) : null,
  ]);
  // the first status as the SSE stream would send it (device / remaining time from the audio socket)
  const ev = rt.meetingAudio?.statusEvent(m);
  const initialStatus: LiveStatus = {
    status: m.status,
    progress: m.progress,
    sttLive: m.sttLiveAvailable,
    mapId: m.mapId,
    ...(m.error ? { error: m.error } : {}),
    ...(ev?.type === "status" && ev.deviceConnected !== undefined ? { deviceConnected: ev.deviceConnected } : {}),
    ...(ev?.type === "status" && ev.remainingSec !== undefined ? { remainingSec: ev.remainingSec } : {}),
  };
  const initial = JSON.parse(JSON.stringify(detail)) as MeetingDetailDto;
  return (
    <MeetingView
      key={id}
      initial={initial}
      initialStatus={initialStatus}
      projectName={project?.isPersonal ? "개인 프로젝트" : (project?.name ?? "")}
      me={{ id: me.id, nickname: me.nickname, username: me.username }}
      canModerate={me.role === "admin" || role === "owner"}
      trashable={trashMapId !== null}
      uploadLimits={{ maxMinutes: settings.uploadMaxMinutes, maxBytes: settings.uploadMaxBytes }}
    />
  );
}
