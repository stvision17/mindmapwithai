import fs from "node:fs/promises";
import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { AppError } from "@/server/errors";
import { can, getMapAccess } from "@/server/authz/permissions";
import { mimeOf, uploadPath } from "@/server/uploads/images";

export const dynamic = "force-dynamic";

/** Serves a node image to users who can view its map. (The proxy skips image-looking paths, so auth is checked here.) */
export async function GET(req: Request, ctx: { params: Promise<{ mapId: string; name: string }> }) {
  try {
    const me = await requireUser(req.headers);
    const { mapId, name } = await ctx.params;
    const file = uploadPath(mapId, name);
    if (!file) throw new AppError("NOT_FOUND", "파일이 없습니다");
    const access = await getMapAccess(getRuntime().db, me.id, mapId);
    if (!can(access, "view")) throw new AppError("NOT_FOUND", "파일이 없습니다");
    let bytes: Buffer;
    try {
      bytes = await fs.readFile(file);
    } catch {
      throw new AppError("NOT_FOUND", "파일이 없습니다");
    }
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Type": mimeOf(name),
        "Content-Length": String(bytes.length),
        "Cache-Control": "private, max-age=86400",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
        "Content-Disposition": "inline",
      },
    });
  } catch (e) {
    return errorResponse(e);
  }
}
