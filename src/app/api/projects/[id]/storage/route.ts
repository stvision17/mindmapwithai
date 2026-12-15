import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { projectStorage, switchToLocalStorage } from "@/server/storage/project";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** GET — the project's storage (members). */
export async function GET(req: Request, { params }: Ctx) {
  try {
    const me = await requireUser(req.headers);
    const { id } = await params;
    return Response.json({ storage: await projectStorage(getRuntime().db, me, id) });
  } catch (e) {
    return errorResponse(e);
  }
}

/** DELETE — 「우리 저장소로 되돌리기」 (manage). */
export async function DELETE(req: Request, { params }: Ctx) {
  try {
    const me = await requireUser(req.headers);
    const { id } = await params;
    await switchToLocalStorage(getRuntime().db, me, id);
    return new Response(null, { status: 204 });
  } catch (e) {
    return errorResponse(e);
  }
}
