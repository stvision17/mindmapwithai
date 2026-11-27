import { requireAdmin } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { getAi } from "@/server/ai/runtime";
import { recheckCredit } from "@/server/ai/service";

export const dynamic = "force-dynamic";

/** 「충전 완료」: one small API call; success clears the credit-exhausted state. */
export async function POST(req: Request) {
  try {
    await requireAdmin(req.headers);
    return Response.json(await recheckCredit(getRuntime().db, getAi().api));
  } catch (e) {
    return errorResponse(e);
  }
}
