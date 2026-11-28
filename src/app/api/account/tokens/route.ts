import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { issueToken, listTokens } from "@/server/services/apiTokens";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const me = await requireUser(req.headers);
    return Response.json({ tokens: await listTokens(getRuntime().db, me.id) });
  } catch (e) {
    return errorResponse(e);
  }
}

/** The only response that ever carries the plain token. */
export async function POST(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    const r = await issueToken(getRuntime().db, me.id, typeof b.name === "string" ? b.name : "");
    return Response.json(r, { status: 201, headers: { "cache-control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
}
