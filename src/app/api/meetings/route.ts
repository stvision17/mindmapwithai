import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { createMeeting, listMeetings, type AttendeeInput } from "@/server/meetings/service";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const projectId = new URL(req.url).searchParams.get("projectId") ?? "";
    const meetings = await listMeetings(getRuntime().db, me, projectId);
    return Response.json({ meetings });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function POST(req: Request) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    const meeting = await createMeeting(getRuntime().db, me, {
      projectId: b.projectId as string,
      title: b.title as string,
      source: b.source as "live" | "upload",
      attendees: (b.attendees ?? []) as AttendeeInput[],
      mapMode: b.mapMode as "auto" | "manual" | undefined,
      mapId: typeof b.mapId === "string" ? b.mapId : undefined,
    });
    return Response.json({ meeting }, { status: 201 });
  } catch (e) {
    return errorResponse(e);
  }
}
