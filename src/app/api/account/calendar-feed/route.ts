import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { feedStatus, issueFeed, revokeFeed } from "@/server/services/calendarFeed";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const me = await requireUser(req.headers);
    return Response.json({ feed: await feedStatus(getRuntime().db, me.id) });
  } catch (e) {
    return errorResponse(e);
  }
}

/** The only response that ever carries the feed URL. Replaces any existing feed. */
export async function POST(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const { token } = await issueFeed(getRuntime().db, me.id);
    const origin = (process.env.APP_URL || new URL(req.url).origin).replace(/\/+$/, "");
    return Response.json({ url: `${origin}/api/calendar/${token}.ics` }, { status: 201, headers: { "cache-control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function DELETE(req: Request) {
  try {
    const me = await requireUser(req.headers);
    await revokeFeed(getRuntime().db, me.id);
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
