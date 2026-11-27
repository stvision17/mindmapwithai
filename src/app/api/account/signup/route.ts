import { getAuth } from "@/server/auth/auth";
import { errorResponse, readJson } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { signUp } from "@/server/services/accounts";
import { enforceSignupRate } from "@/server/signupGuard";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    enforceSignupRate(req.headers);
    const b = await readJson(req);
    const r = await signUp(getRuntime().db, getAuth(), {
      username: String(b.username ?? ""),
      password: String(b.password ?? ""),
      nickname: String(b.nickname ?? ""),
      contactEmail: typeof b.contactEmail === "string" ? b.contactEmail : undefined,
      phone: typeof b.phone === "string" ? b.phone : undefined,
      inviteToken: typeof b.inviteToken === "string" ? b.inviteToken : undefined,
    });
    return Response.json(r, { status: 201 });
  } catch (e) {
    return errorResponse(e);
  }
}
