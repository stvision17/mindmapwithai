import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { searchUsers } from "@/server/services/invites";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    await requireUser(req.headers);
    const q = new URL(req.url).searchParams.get("q") ?? "";
    return Response.json({ users: await searchUsers(getRuntime().db, q) });
  } catch (e) {
    return errorResponse(e);
  }
}
