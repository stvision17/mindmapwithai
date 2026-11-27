import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { addComment, listComments } from "@/server/services/comments";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const mapId = new URL(req.url).searchParams.get("mapId") ?? "";
    const comments = await listComments(getRuntime().db, me.id, mapId);
    return Response.json({ comments });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function POST(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    const comment = await addComment(getRuntime().db, me.id, {
      mapId: b.mapId as string,
      nodeId: b.nodeId as string,
      body: b.body as string,
    });
    return Response.json({ comment }, { status: 201 });
  } catch (e) {
    return errorResponse(e);
  }
}
