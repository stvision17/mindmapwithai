import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { listTrash } from "@/server/services/maps";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const me = await requireUser(req.headers);
    return Response.json({ maps: await listTrash(getRuntime().db, me.id) });
  } catch (e) {
    return errorResponse(e);
  }
}
