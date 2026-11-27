import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { createProject, listProjectsForUser } from "@/server/services/projects";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const me = await requireUser(req.headers);
    return Response.json({ projects: await listProjectsForUser(getRuntime().db, me.id) });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function POST(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    const p = await createProject(getRuntime().db, me.id, { name: b.name as string });
    return Response.json({ project: p }, { status: 201 });
  } catch (e) {
    return errorResponse(e);
  }
}
