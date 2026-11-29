import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { createSignupLimiter, type SignupLimiter } from "@/server/signupGuard";
import { getMeetingAccess } from "./service";
import { sttHealthy } from "./stt-health";

/** Requests per user and meeting per minute (the meeting page asks on open and on a few status changes). */
export const WARM_LIMIT = 12;
const WARM_WINDOW_MS = 60_000;

declare global {
  var __mindmapWarmLimiter: SignupLimiter | undefined;
}

const limiter = () => (globalThis.__mindmapWarmLimiter ??= createSignupLimiter({ max: WARM_LIMIT, windowMs: WARM_WINDOW_MS }));

/** Tests: a fresh window. */
export function resetWarmLimiter(): void {
  globalThis.__mindmapWarmLimiter = undefined;
}

/**
 * POST /api/meetings/warm: needs a meeting the caller can manage (VALIDATION without an id, NOT_FOUND for a
 * non-member, FORBIDDEN for a viewer), RATE_LIMITED past WARM_LIMIT a minute. Answers whether the STT PC is up
 * (the page's 「받아쓰기 요청」 needs that on done/failed meetings too) and asks the STT service to load the live
 * model only for a live meeting that is `ready` or `recording`; a failed warm-up is ignored.
 */
export async function warmForMeeting(db: DB, u: SessionUser, meetingId: unknown): Promise<{ sttUp: boolean }> {
  if (typeof meetingId !== "string" || !meetingId || meetingId.length > 100) throw new AppError("VALIDATION", "잘못된 요청입니다");
  const { meeting: m, access } = await getMeetingAccess(db, u, meetingId);
  if (access !== "manage") throw new AppError("FORBIDDEN", "권한이 없습니다");
  if (!limiter().hit(`${u.id}:${m.id}`)) throw new AppError("RATE_LIMITED", "요청이 너무 많아요. 잠시 뒤 다시 시도하세요");
  const sttUp = await sttHealthy();
  const stt = getRuntime().stt;
  const live = m.source === "live" && (m.status === "ready" || m.status === "recording");
  if (stt && sttUp && live) void stt.warm?.().catch(() => {});
  return { sttUp };
}
