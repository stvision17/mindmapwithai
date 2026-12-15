import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { contentDisposition } from "@/server/export/filename";
import { openFile } from "@/server/storage/files";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/files/{id}: a stored file (material original, minutes, node attachment) for whoever may see its meeting or map. */
export async function GET(req: Request, { params }: Ctx) {
  try {
    const me = await requireUser(req.headers);
    const { id } = await params;
    const f = await openFile(getRuntime().db, me, id);
    return new Response(f.stream, {
      headers: {
        // never rendered by the browser: an attachment could be HTML or a script
        "Content-Type": "application/octet-stream",
        "Content-Disposition": contentDisposition(f.name),
        "Content-Length": String(f.size),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (e) {
    return errorResponse(e);
  }
}
