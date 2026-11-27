import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { createMap, listMaps } from "@/server/services/maps";
import type { TemplateKey } from "@/lib/mindmap/templates";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const sp = new URL(req.url).searchParams;
    const maps = await listMaps(getRuntime().db, me.id, {
      projectId: sp.get("projectId") || undefined,
      folderId: sp.get("folderId") || undefined,
      tag: sp.get("tag") || undefined,
      query: sp.get("query") || undefined,
      favoritesOnly: sp.get("favorites") === "1",
      sort: sp.get("sort") === "created" ? "created" : "updated",
    });
    return Response.json({ maps });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function POST(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    const m = await createMap(getRuntime().db, me.id, {
      projectId: typeof b.projectId === "string" ? b.projectId : undefined,
      folderId: typeof b.folderId === "string" ? b.folderId : undefined,
      title: b.title as string,
      templateKey: b.templateKey as TemplateKey,
    });
    return Response.json({ map: m }, { status: 201 });
  } catch (e) {
    return errorResponse(e);
  }
}
