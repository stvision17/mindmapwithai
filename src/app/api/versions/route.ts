import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { createVersion, listVersionsWithAuthors } from "@/server/services/versions";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const mapId = new URL(req.url).searchParams.get("mapId") ?? "";
    const versions = await listVersionsWithAuthors(getRuntime().db, me.id, mapId);
    return Response.json({ versions });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function POST(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    const version = await createVersion(getRuntime().db, b.mapId as string, me.id, b.label as string | undefined);
    return Response.json({ version }, { status: 201 });
  } catch (e) {
    return errorResponse(e);
  }
}
