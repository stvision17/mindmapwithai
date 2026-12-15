import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { getAi } from "@/server/ai/runtime";
import { listMaterials } from "@/server/meetings/materials";
import { MATERIAL_BUSY_MESSAGE, materialConversionBusy } from "@/server/meetings/material-convert";
import { googleConfigured } from "@/server/storage/google";
import { importMaterialFromDrive } from "@/server/storage/personal";

export const dynamic = "force-dynamic";

/** POST `{ fileId }` — 「내 드라이브에서 가져오기」: a file from my Google Drive as a meeting material. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    assertMeetingsEnabled();
    if (!googleConfigured()) throw new AppError("NOT_FOUND", "찾을 수 없습니다");
    const me = await requireUser(req.headers);
    const { id } = await ctx.params;
    const { fileId } = await readJson(req);
    if (typeof fileId !== "string") throw new AppError("VALIDATION", "잘못된 파일입니다");
    if (materialConversionBusy()) throw new AppError("RATE_LIMITED", MATERIAL_BUSY_MESSAGE);
    const db = getRuntime().db;
    const ai = getAi();
    await importMaterialFromDrive(db, { api: ai.api, cli: ai.cli }, me, id, fileId);
    getRuntime().onMaterialsChanged?.(id);
    return Response.json({ materials: await listMaterials(db, id) });
  } catch (e) {
    return errorResponse(e);
  }
}
