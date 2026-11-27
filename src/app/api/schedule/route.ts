import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { createScheduleItem, getCalendarEntries, listScheduleItems, type ScheduleStatus } from "@/server/services/schedule";

export const dynamic = "force-dynamic";
const UUID = /^[0-9a-f-]{36}$/i;

export async function GET(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const sp = new URL(req.url).searchParams;
    const projectId = sp.get("projectId") ?? undefined;
    if (projectId !== undefined && !UUID.test(projectId)) throw new AppError("VALIDATION", "projectId 가 올바르지 않습니다");
    const range = { from: sp.get("from") ?? "", to: sp.get("to") ?? "" };
    const db = getRuntime().db;
    if (sp.get("entries") === "1") {
      const entries = await getCalendarEntries(db, me.id, { ...range, projectId, includeMapActivity: sp.get("maps") !== "0" });
      return Response.json({ entries });
    }
    const status = (sp.get("status") ?? undefined) as ScheduleStatus | undefined;
    return Response.json({ items: await listScheduleItems(db, me.id, { ...range, projectId, status }) });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function POST(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    if (typeof b.projectId !== "string" || !UUID.test(b.projectId)) throw new AppError("VALIDATION", "projectId 가 필요합니다");
    if (b.mapId != null && (typeof b.mapId !== "string" || !UUID.test(b.mapId))) throw new AppError("VALIDATION", "mapId 가 올바르지 않습니다");
    const item = await createScheduleItem(getRuntime().db, me.id, {
      projectId: b.projectId,
      title: b.title as string,
      startDate: b.startDate as string,
      endDate: b.endDate as string,
      assignee: b.assignee as string | undefined,
      status: b.status as ScheduleStatus | undefined,
      mapId: (b.mapId as string | null | undefined) ?? undefined,
      memo: b.memo as string | undefined,
    });
    return Response.json({ item }, { status: 201 });
  } catch (e) {
    return errorResponse(e);
  }
}
