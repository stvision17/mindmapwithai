import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { deleteMaterial, listMaterials } from "@/server/meetings/materials";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; materialId: string }> };

/** Removes one material of the meeting (manage access). Answers `{ materials }`. */
export async function DELETE(req: Request, { params }: Ctx) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id, materialId } = await params;
    const db = getRuntime().db;
    await deleteMaterial(db, me, id, materialId);
    getRuntime().onMaterialsChanged?.(id);
    return Response.json({ materials: await listMaterials(db, id) });
  } catch (e) {
    return errorResponse(e);
  }
}
