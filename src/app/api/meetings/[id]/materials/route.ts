import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { getAi } from "@/server/ai/runtime";
import { addMaterial, checkMaterialUpload, listMaterials, MATERIAL_MAX_BYTES, readBodyLimited } from "@/server/meetings/materials";
import { MATERIAL_BUSY_MESSAGE, materialConversionBusy } from "@/server/meetings/material-convert";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * `PUT ?name=<file name>` with the raw bytes of one material (.md / .txt / .docx / .pptx, at most 9 MB). Not
 * multipart. Next's proxy buffer (10 MB, `proxyClientMaxBodySize`) silently truncates larger bodies, so the limit
 * stays under it; a Content-Length over the limit is refused before reading, and reading stops at the limit whatever
 * was declared. Answers `{ materials }` (no markdown).
 */
export async function PUT(req: Request, { params }: Ctx) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id } = await params;
    const name = new URL(req.url).searchParams.get("name") ?? "";
    if (!name.trim()) throw new AppError("VALIDATION", "파일 이름이 없어요");
    const len = req.headers.get("content-length");
    const declared = len !== null && /^\d{1,16}$/.test(len) ? Number(len) : null;
    const db = getRuntime().db;
    await checkMaterialUpload(db, me, id);
    // a full conversion queue is refused before the body (up to 9 MB) is read into memory
    if (materialConversionBusy()) throw new AppError("RATE_LIMITED", MATERIAL_BUSY_MESSAGE);
    // a declared length over the limit is refused here, before any byte is read
    const bytes = await readBodyLimited(req.body, declared, MATERIAL_MAX_BYTES);
    const ai = getAi();
    await addMaterial(db, { api: ai.api, cli: ai.cli }, me, id, { name, bytes });
    getRuntime().onMaterialsChanged?.(id);
    return Response.json({ materials: await listMaterials(db, id) });
  } catch (e) {
    return errorResponse(e);
  }
}
