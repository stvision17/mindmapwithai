import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { googleConfigured } from "@/server/storage/google";
import { importAttachmentFromDrive } from "@/server/storage/personal";

export const dynamic = "force-dynamic";

/** POST `{ fileId }` — a node attachment from my Google Drive (map editors). */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    if (!googleConfigured()) throw new AppError("NOT_FOUND", "찾을 수 없습니다");
    const me = await requireUser(req.headers);
    const { id } = await ctx.params;
    const { fileId } = await readJson(req);
    if (typeof fileId !== "string") throw new AppError("VALIDATION", "잘못된 파일입니다");
    const file = await importAttachmentFromDrive(getRuntime().db, me, id, fileId);
    return Response.json({ file: { id: file.id, name: file.name, size: file.size } }, { status: 201 });
  } catch (e) {
    return errorResponse(e);
  }
}
