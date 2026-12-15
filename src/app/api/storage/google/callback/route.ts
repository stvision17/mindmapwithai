import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { googleConfigured } from "@/server/storage/google";
import { backToFor, finishConnect } from "@/server/storage/connect";
import { backWithError, siteUrl } from "../../redirect";

export const dynamic = "force-dynamic";

/** Google sends the browser back here with `code` and `state` (or `error` when the user said no). */
export async function GET(req: Request) {
  try {
    if (!googleConfigured()) throw new AppError("NOT_FOUND", "찾을 수 없습니다");
    const me = await requireUser(req.headers);
    const q = new URL(req.url).searchParams;
    const state = q.get("state") ?? "";
    const db = getRuntime().db;
    if (q.get("error")) return backWithError(await backToFor(db, me, state), "구글 드라이브 연결을 취소했어요");
    try {
      const { redirect } = await finishConnect(db, me, { state, code: q.get("code") ?? "" });
      return Response.redirect(siteUrl(redirect), 303);
    } catch (e) {
      console.warn("[storage] connect failed", (e as Error).message);
      return backWithError("/settings#storage", e instanceof AppError ? e.message : "구글 드라이브를 연결하지 못했어요");
    }
  } catch (e) {
    return errorResponse(e);
  }
}
