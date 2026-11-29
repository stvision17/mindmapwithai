import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { mailEnabled } from "@/server/mail/config";
import { getMailPrefs, MAIL_KINDS, setMailPrefs, type MailPrefs } from "@/server/mail/recipients";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const me = await requireUser(req.headers);
    // off: no mail_pref query (prefs: null); PUT still saves choices for when mail is turned on
    if (!mailEnabled()) return Response.json({ enabled: false, prefs: null });
    return Response.json({ enabled: true, prefs: await getMailPrefs(getRuntime().db, me.id) });
  } catch (e) {
    return errorResponse(e);
  }
}

/** Body: any of { invite, digest, meeting_report, signup } as booleans; the others keep their value. */
export async function PUT(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    const patch: Partial<MailPrefs> = {};
    for (const k of MAIL_KINDS) {
      if (b[k] === undefined) continue;
      if (typeof b[k] !== "boolean") throw new AppError("VALIDATION", "잘못된 요청입니다");
      patch[k] = b[k];
    }
    return Response.json({ prefs: await setMailPrefs(getRuntime().db, me.id, patch) });
  } catch (e) {
    return errorResponse(e);
  }
}
