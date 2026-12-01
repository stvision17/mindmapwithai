import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { creditSummary } from "@/server/ai/usage";

export const dynamic = "force-dynamic";

/** GET /api/ai/credit: this month's AI credit for the top-bar chip (totals and the caller's own figures only). */
export async function GET(req: Request) {
  try {
    const me = await requireUser(req.headers);
    return Response.json(await creditSummary(getRuntime().db, me.id), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
}
