import { requireAdmin } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { setFeatures, type FeaturesPatch } from "@/server/services/accounts";

export const dynamic = "force-dynamic";

/** PUT `{ ai?, search?, meeting? }` (booleans): switches a user's paid bundles; answers `{ features }`. */
export async function PUT(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const me = await requireAdmin(req.headers);
    const b = await readJson(req);
    const features = await setFeatures(getRuntime().db, me.id, (await ctx.params).id, b as FeaturesPatch);
    return Response.json({ features });
  } catch (e) {
    return errorResponse(e);
  }
}
