import { requireAdmin } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { AI_MONTHLY_LIMIT_KEY, getAiMonthlyLimit, setSetting } from "@/server/services/settings";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    await requireAdmin(req.headers);
    return Response.json({ aiMonthlyLimit: await getAiMonthlyLimit(getRuntime().db) });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function PUT(req: Request) {
  try {
    await requireAdmin(req.headers);
    const b = await readJson(req);
    const n = b.aiMonthlyLimit;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 1_000_000) {
      throw new AppError("VALIDATION", "월 한도는 0 이상의 정수여야 합니다");
    }
    await setSetting(getRuntime().db, AI_MONTHLY_LIMIT_KEY, n);
    return Response.json({ aiMonthlyLimit: n });
  } catch (e) {
    return errorResponse(e);
  }
}
