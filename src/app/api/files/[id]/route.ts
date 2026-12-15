import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { contentDisposition } from "@/server/export/filename";
import { deleteStoredFile, openFile } from "@/server/storage/files";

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
        // a Drive file may have been edited there since: its recorded size is not trusted
        ...(f.driver === "local" ? { "Content-Length": String(f.size) } : {}),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (e) {
    return errorResponse(e);
  }
}

/** DELETE /api/files/{id}: saved minutes only (manage access to the meeting). */
export async function DELETE(req: Request, { params }: Ctx) {
  try {
    const me = await requireUser(req.headers);
    const { id } = await params;
    await deleteStoredFile(getRuntime().db, me, id);
    return new Response(null, { status: 204 });
  } catch (e) {
    return errorResponse(e);
  }
}
