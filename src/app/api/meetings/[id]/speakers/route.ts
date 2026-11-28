import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { getMeetingDetail, setSpeakerNames } from "@/server/meetings/service";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export async function PUT(req: Request, { params }: Ctx) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id } = await params;
    const b = await readJson(req);
    const db = getRuntime().db;
    await setSpeakerNames(db, me, id, b.map as { speaker: number; attendeeId: string }[]);
    return Response.json(await getMeetingDetail(db, me, id));
  } catch (e) {
    return errorResponse(e);
  }
}
