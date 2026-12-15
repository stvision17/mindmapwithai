import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { googleConfigured } from "@/server/storage/google";
import { startConnect, type ConnectPurpose } from "@/server/storage/connect";
import { backWithError } from "../../redirect";

export const dynamic = "force-dynamic";

/** GET ?purpose=personal | purpose=project&projectId= — starts connecting a Google Drive (redirect to Google). */
export async function GET(req: Request) {
  let back = "/settings#storage";
  try {
    if (!googleConfigured()) throw new AppError("NOT_FOUND", "찾을 수 없습니다");
    const me = await requireUser(req.headers);
    const q = new URL(req.url).searchParams;
    const projectId = q.get("projectId");
    const purpose: ConnectPurpose | null =
      q.get("purpose") === "personal" ? { kind: "personal" } : q.get("purpose") === "project" && projectId ? { kind: "project", projectId } : null;
    if (!purpose) throw new AppError("VALIDATION", "잘못된 요청입니다");
    if (purpose.kind === "project") back = `/projects/${encodeURIComponent(purpose.projectId)}/settings#storage`;
    return Response.redirect(await startConnect(getRuntime().db, me, purpose), 303);
  } catch (e) {
    if (e instanceof AppError && e.code !== "NOT_FOUND" && e.code !== "UNAUTHORIZED") {
      return backWithError(back, e.code === "FEATURE_OFF" ? "featureoff" : e.code === "FORBIDDEN" ? "forbidden" : e);
    }
    return errorResponse(e);
  }
}
