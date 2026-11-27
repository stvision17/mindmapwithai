import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { inviteToProject } from "@/server/services/invites";
import type { ProjectRole } from "@/server/services/projects";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    await inviteToProject(
      getRuntime().db,
      me.id,
      String(b.projectId ?? ""),
      String(b.username ?? ""),
      String(b.role ?? "") as ProjectRole,
    );
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
