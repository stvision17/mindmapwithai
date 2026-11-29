import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { listProjectsForUser } from "@/server/services/projects";
import { canCreateMapInProject } from "@/server/authz/permissions";

export const dynamic = "force-dynamic";

/**
 * Loads the live STT model ahead of a recording (the meeting pages call it on open). Needs manage access (owner or
 * editor, or admin) in at least one project. Answers `{ sttUp }` (the STT PC answered /health); a failed warm-up is
 * ignored.
 */
export async function POST(req: Request) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const rt = getRuntime();
    const admin = me.role === "admin";
    if (!admin) {
      const projects = await listProjectsForUser(rt.db, me.id);
      if (!projects.some((p) => canCreateMapInProject(false, p.myRole))) throw new AppError("FORBIDDEN", "권한이 없습니다");
    }
    const stt = rt.stt;
    const sttUp = stt ? await stt.health().catch(() => false) : false;
    if (stt && sttUp) void stt.warm?.().catch(() => {});
    return Response.json({ sttUp }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
}
