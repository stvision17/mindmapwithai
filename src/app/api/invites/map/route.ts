import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import type { MapRole } from "@/server/authz/permissions";
import { inviteToMap, removeMapInvite } from "@/server/services/invites";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    await inviteToMap(
      getRuntime().db,
      me.id,
      String(b.mapId ?? ""),
      String(b.username ?? ""),
      String(b.role ?? "") as MapRole,
    );
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function DELETE(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    await removeMapInvite(getRuntime().db, me.id, String(b.mapId ?? ""), String(b.userId ?? ""));
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
