import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { deleteMeeting, getMeetingDetail, updateMeeting, type AttendeeInput } from "@/server/meetings/service";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(req: Request, { params }: Ctx) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id } = await params;
    return Response.json(await getMeetingDetail(getRuntime().db, me, id));
  } catch (e) {
    return errorResponse(e);
  }
}

export async function PATCH(req: Request, { params }: Ctx) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id } = await params;
    const b = await readJson(req);
    const db = getRuntime().db;
    await updateMeeting(db, me, id, {
      title: b.title as string | undefined,
      attendees: b.attendees as (AttendeeInput & { id?: string })[] | undefined,
    });
    return Response.json(await getMeetingDetail(db, me, id));
  } catch (e) {
    return errorResponse(e);
  }
}

export async function DELETE(req: Request, { params }: Ctx) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id } = await params;
    await deleteMeeting(getRuntime().db, me, id);
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
