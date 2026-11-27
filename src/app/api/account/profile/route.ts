import { requireUser } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { getProfile, updateProfile, type ProfileInput } from "@/server/services/accounts";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const me = await requireUser(req.headers);
    return Response.json({ profile: await getProfile(getRuntime().db, me.id) });
  } catch (e) {
    return errorResponse(e);
  }
}

const optStr = (v: unknown) => (v === null ? null : typeof v === "string" ? v : undefined);

export async function PATCH(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const b = await readJson(req);
    const input: ProfileInput = {
      theme: typeof b.theme === "string" ? (b.theme as ProfileInput["theme"]) : undefined,
      nickname: typeof b.nickname === "string" ? b.nickname : undefined,
      contactEmail: optStr(b.contactEmail),
      phone: optStr(b.phone),
    };
    const db = getRuntime().db;
    await updateProfile(db, me.id, input);
    return Response.json({ profile: await getProfile(db, me.id) });
  } catch (e) {
    return errorResponse(e);
  }
}
