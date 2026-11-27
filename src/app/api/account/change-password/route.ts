import { getAuth } from "@/server/auth/auth";
import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { changeOwnPassword } from "@/server/services/accounts";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    const current = await getAuth().api.getSession({ headers: req.headers });
    await changeOwnPassword(
      getRuntime().db,
      getAuth(),
      me.id,
      String(b.current ?? ""),
      String(b.next ?? ""),
      current?.session.id,
    );
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
