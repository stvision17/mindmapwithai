import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { AppError } from "@/server/errors";
import { moveMapToFolder, moveMapToProject, renameMap, setMapTags, softDeleteMap } from "@/server/services/maps";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ id: string }> };

/** Partial update: any of title, tags, folderId (string | null), projectId. */
export async function PATCH(req: Request, ctx: Ctx) {
  try {
    const me = await requireUser(req.headers);
    const { id } = await ctx.params;
    const b = await readJson(req);
    const db = getRuntime().db;
    if ("projectId" in b) {
      if (typeof b.projectId !== "string") throw new AppError("VALIDATION", "잘못된 프로젝트입니다");
      await moveMapToProject(db, me.id, id, b.projectId);
    }
    if ("folderId" in b) {
      if (b.folderId !== null && typeof b.folderId !== "string") throw new AppError("VALIDATION", "잘못된 폴더입니다");
      await moveMapToFolder(db, me.id, id, b.folderId);
    }
    if ("title" in b) await renameMap(db, me.id, id, b.title as string);
    if ("tags" in b) await setMapTags(db, me.id, id, b.tags as string[]);
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function DELETE(req: Request, ctx: Ctx) {
  try {
    const me = await requireUser(req.headers);
    await softDeleteMap(getRuntime().db, me.id, (await ctx.params).id);
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
