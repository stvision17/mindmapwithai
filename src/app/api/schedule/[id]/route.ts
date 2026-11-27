import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { deleteScheduleItem, updateScheduleItem, type SchedulePatch, type ScheduleStatus } from "@/server/services/schedule";

export const dynamic = "force-dynamic";
const UUID = /^[0-9a-f-]{36}$/i;

type Ctx = { params: Promise<{ id: string }> };

async function itemId(ctx: Ctx) {
  const { id } = await ctx.params;
  if (!UUID.test(id)) throw new AppError("NOT_FOUND", "일정을 찾을 수 없습니다");
  return id;
}

export async function PATCH(req: Request, ctx: Ctx) {
  try {
    const me = await requireUser(req.headers);
    const id = await itemId(ctx);
    const b = await readJson(req);
    if (b.mapId != null && (typeof b.mapId !== "string" || !UUID.test(b.mapId))) throw new AppError("VALIDATION", "mapId 가 올바르지 않습니다");
    const patch: SchedulePatch = {};
    if ("title" in b) patch.title = b.title as string;
    if ("startDate" in b) patch.startDate = b.startDate as string;
    if ("endDate" in b) patch.endDate = b.endDate as string;
    if ("assignee" in b) patch.assignee = b.assignee as string;
    if ("memo" in b) patch.memo = b.memo as string;
    if ("status" in b) patch.status = b.status as ScheduleStatus;
    if ("mapId" in b) patch.mapId = (b.mapId as string | null) ?? null;
    return Response.json({ item: await updateScheduleItem(getRuntime().db, me.id, id, patch) });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function DELETE(req: Request, ctx: Ctx) {
  try {
    const me = await requireUser(req.headers);
    await deleteScheduleItem(getRuntime().db, me.id, await itemId(ctx));
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
