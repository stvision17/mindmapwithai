import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { createSignupInvite } from "@/server/services/invites";
import type { ProjectRole } from "@/server/services/projects";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    const r = await createSignupInvite(getRuntime().db, me.id, {
      projectId: typeof b.projectId === "string" && b.projectId ? b.projectId : undefined,
      role: typeof b.role === "string" ? (b.role as ProjectRole) : undefined,
      expiresInDays: typeof b.expiresInDays === "number" ? b.expiresInDays : undefined,
    });
    return Response.json(r, { status: 201 });
  } catch (e) {
    return errorResponse(e);
  }
}
