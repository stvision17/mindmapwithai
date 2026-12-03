import { AppError, type AppErrorCode } from "@/server/errors";

const STATUS: Partial<Record<AppErrorCode, number>> = {
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  ACCOUNT_PENDING: 403,
  ACCOUNT_BANNED: 403,
  PASSWORD_CHANGE_REQUIRED: 403,
  USERNAME_TAKEN: 409,
  INVITE_INVALID: 400,
  VALIDATION: 400,
  RATE_LIMITED: 429,
  SIGNUP_CLOSED: 503,
  AI_LIMIT: 429,
  AI_EXHAUSTED: 503,
  AI_UNAVAILABLE: 503,
  AI_FAILED: 502,
  FEATURE_OFF: 403,
  CONFLICT: 409,
  MEETING_LIMIT: 429,
  LIMIT: 409,
  STT_UNAVAILABLE: 503,
  TOO_LARGE: 413,
  MAIL_FAILED: 502,
};

/** Maps thrown errors to a JSON response `{ code, message }`. */
export function errorResponse(e: unknown): Response {
  if (e instanceof AppError) {
    return Response.json({ code: e.code, message: e.message }, { status: STATUS[e.code] ?? 400 });
  }
  console.error(e);
  return Response.json({ code: "INTERNAL", message: "서버 오류" }, { status: 500 });
}

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const b = await req.json();
    if (b && typeof b === "object") return b as Record<string, unknown>;
  } catch {}
  throw new AppError("VALIDATION", "잘못된 요청입니다");
}
