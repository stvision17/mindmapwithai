import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { googleConfigured } from "@/server/storage/google";
import { pickerToken } from "@/server/storage/personal";

export const dynamic = "force-dynamic";

/** GET — a short-lived access token of my Google connection and the app ids, for the browser's Picker. */
export async function GET(req: Request) {
  try {
    if (!googleConfigured()) throw new AppError("NOT_FOUND", "찾을 수 없습니다");
    const me = await requireUser(req.headers);
    return Response.json(await pickerToken(getRuntime().db, me), { headers: { "Cache-Control": "private, no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
}
