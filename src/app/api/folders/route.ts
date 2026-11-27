import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { createFolder, listFolders } from "@/server/services/maps";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const projectId = new URL(req.url).searchParams.get("projectId") ?? "";
    return Response.json({ folders: await listFolders(getRuntime().db, me.id, projectId) });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function POST(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    const f = await createFolder(getRuntime().db, me.id, b.projectId as string, b.name as string);
    return Response.json({ folder: f }, { status: 201 });
  } catch (e) {
    return errorResponse(e);
  }
}
