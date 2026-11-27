import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { listDeletedProjects } from "@/server/services/projects";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const me = await requireUser(req.headers);
    return Response.json({ projects: await listDeletedProjects(getRuntime().db, me.id) });
  } catch (e) {
    return errorResponse(e);
  }
}
