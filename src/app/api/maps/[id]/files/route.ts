import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { readBodyLimited } from "@/server/meetings/materials";
import { checkAttachmentUpload, saveAttachment } from "@/server/storage/attachments";

export const dynamic = "force-dynamic";

/** Same limit as meeting materials: Next's proxy buffer (10 MB) silently truncates larger bodies. */
const ATTACHMENT_MAX_BYTES = 9_000_000;

/** The client's file name without folders or control characters, at most 200 characters. */
const cleanName = (raw: string) =>
  [...(raw.split(/[\\/]/).pop() ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim()].slice(-200).join("");

/** PUT /api/maps/{id}/files?name=<file name> with the raw bytes: a node attachment (editors; at most 9 MB). */
export async function PUT(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const me = await requireUser(req.headers);
    const { id } = await ctx.params;
    const name = cleanName(new URL(req.url).searchParams.get("name") ?? "");
    if (!name) throw new AppError("VALIDATION", "파일 이름이 없어요");
    // refused before up to 9 MB of body is read
    await checkAttachmentUpload(getRuntime().db, me.id, id);
    const len = req.headers.get("content-length");
    const declared = len !== null && /^\d{1,16}$/.test(len) ? Number(len) : null;
    const bytes = await readBodyLimited(req.body, declared, ATTACHMENT_MAX_BYTES);
    if (!bytes.length) throw new AppError("VALIDATION", "빈 파일은 첨부할 수 없어요");
    const file = await saveAttachment(getRuntime().db, me.id, id, name, bytes);
    return Response.json({ file: { id: file.id, name: file.name, size: file.size } }, { status: 201 });
  } catch (e) {
    return errorResponse(e);
  }
}
