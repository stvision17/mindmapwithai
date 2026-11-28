import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { moveComments } from "@/server/services/comments";

export const dynamic = "force-dynamic";

/** `{ mapId, moves: [{ to, from: [nodeId…] }] }` — after 가지 줄이기, moves merged nodes' comments. */
export async function POST(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    const moved = await moveComments(getRuntime().db, me.id, { mapId: b.mapId, moves: b.moves });
    return Response.json({ moved });
  } catch (e) {
    return errorResponse(e);
  }
}
