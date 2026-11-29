import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { getAi } from "@/server/ai/runtime";
import { runAi, type AiInput } from "@/server/ai/service";
import { isSearchCategory } from "@/lib/mindmap/searchCategory";

export const dynamic = "force-dynamic";

const str = (v: unknown, name: string): string => {
  if (typeof v !== "string" || !v || v.length > 100) throw new AppError("VALIDATION", `${name} 이(가) 필요합니다`);
  return v;
};

/**
 * POST /api/ai/{expand|organize|reduce|summarize|document}. Returns the AI result only; the map is
 * never changed here (the editor applies a result after the user confirms it).
 */
export async function POST(req: Request, ctx: { params: Promise<{ feature: string }> }) {
  try {
    const me = await requireUser(req.headers);
    const { feature } = await ctx.params;
    const b = await readJson(req);
    const mapId = str(b.mapId, "mapId");
    let input: AiInput;
    if (feature === "expand") {
      const count = b.count === undefined ? undefined : Number(b.count);
      if (count !== undefined && (!Number.isInteger(count) || count < 1 || count > 10)) {
        throw new AppError("VALIDATION", "개수는 1~10 사이여야 합니다");
      }
      // Web search category (used only when the node asks for a search); absent = all.
      const category = b.category;
      if (category !== undefined && !isSearchCategory(category)) throw new AppError("VALIDATION", "검색 분류가 올바르지 않아요");
      input = { feature, mapId, nodeId: str(b.nodeId, "nodeId"), count, ...(category !== undefined ? { category } : {}) };
    } else if (feature === "organize" || feature === "reduce") {
      input = { feature, mapId, nodeId: str(b.nodeId, "nodeId") };
    } else if (feature === "summarize" || feature === "document") {
      input = { feature, mapId };
    } else {
      throw new AppError("NOT_FOUND", "알 수 없는 AI 기능입니다");
    }
    const ai = getAi();
    const rt = getRuntime();
    return Response.json(await runAi({ db: rt.db, api: ai.api, cli: ai.cli, collab: rt.collab }, me.id, input));
  } catch (e) {
    return errorResponse(e);
  }
}
