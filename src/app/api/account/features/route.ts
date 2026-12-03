import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { getFeatures } from "@/server/authz/features";

export const dynamic = "force-dynamic";

/** The session user's own paid bundles: `{ features: { ai, search, meeting }, isMaster }` (a master has all). */
export async function GET(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const { isMaster, ...features } = await getFeatures(getRuntime().db, me.id);
    return Response.json({ features, isMaster });
  } catch (e) {
    return errorResponse(e);
  }
}
