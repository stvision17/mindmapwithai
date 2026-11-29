import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { sendTestMail } from "@/server/mail/testMail";

export const dynamic = "force-dynamic";

/** Sends one test mail now to the caller's contact address (1 per user per 10 minutes). */
export async function POST(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const { to } = await sendTestMail(getRuntime().db, me.id);
    return Response.json({ ok: true, to });
  } catch (e) {
    return errorResponse(e);
  }
}
