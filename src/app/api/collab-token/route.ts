import { requireUser } from "@/server/auth/session";
import { getAuth } from "@/server/auth/auth";
import { errorResponse } from "@/server/api";
import { collabSecret, signCollabToken } from "@/server/collab/auth";

export const dynamic = "force-dynamic";

/** Short-lived (5 min) token for the /collab websocket; map access is checked per connection. */
export async function GET(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const token = signCollabToken(collabSecret(getAuth()), me.id);
    return Response.json({ token }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
}
