import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { createFolder, listFolders } from "@/server/services/maps";

export const dynamic = "force-dynamic";
const UUID = /^[0-9a-f-]{36}$/i;

export async function GET(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const projectId = new URL(req.url).searchParams.get("projectId");
    if (!projectId || !UUID.test(projectId)) throw new AppError("VALIDATION", "projectId 가 필요합니다");
    return Response.json({ folders: await listFolders(getRuntime().db, me.id, projectId) });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function POST(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    if (typeof b.projectId !== "string" || !UUID.test(b.projectId)) throw new AppError("VALIDATION", "projectId 가 필요합니다");
    const f = await createFolder(getRuntime().db, me.id, b.projectId, b.name as string);
    return Response.json({ folder: f }, { status: 201 });
  } catch (e) {
    return errorResponse(e);
  }
}
