import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { user } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { createRateLimiter } from "@/server/rateLimit";
import { isValidContactEmail } from "@/lib/email";
import { appBaseUrl, createMailTransport, mailConfig, sendErrorReason, type MailTransport } from "./config";
import { composeTest } from "./compose";

export const TEST_MAIL_WINDOW_MS = 10 * 60_000;

let limiter = createRateLimiter(1, () => Date.now(), TEST_MAIL_WINDOW_MS);
/** Tests: a fresh limiter (optionally on a fake clock). */
export function resetTestMailLimiter(now: () => number = () => Date.now()): void {
  limiter = createRateLimiter(1, now, TEST_MAIL_WINDOW_MS);
}

const fail = (reason: string) => `보내지 못했어요: ${reason}`;

/**
 * 「시험 메일 보내기」: sent at once (not through the outbox) to the caller's own contact address, once per user per
 * 10 minutes. Errors carry a short reason only, never the SMTP server's text.
 */
export async function sendTestMail(db: DB, userId: string, transport?: MailTransport): Promise<{ to: string }> {
  const cfg = mailConfig();
  if (!cfg) throw new AppError("CONFLICT", fail("메일 기능이 꺼져 있어요"));
  const [u] = await db.select({ contactEmail: user.contactEmail }).from(user).where(eq(user.id, userId)).limit(1);
  if (!u || !isValidContactEmail(u.contactEmail)) throw new AppError("VALIDATION", fail("연락용 이메일이 없거나 형식이 맞지 않아요"));
  const base = appBaseUrl();
  if (!base) throw new AppError("CONFLICT", fail("서버 주소(APP_URL)가 설정되지 않았어요"));
  if (!limiter.take(userId).ok) throw new AppError("RATE_LIMITED", fail("시험 메일은 10분에 한 번만 보낼 수 있어요"));
  const t = transport ?? createMailTransport(cfg)!;
  try {
    await t.sendMail({ from: cfg.from, to: u.contactEmail, ...composeTest(base) });
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    console.warn(`[mail] test mail to user ${userId} failed${typeof code === "string" ? ` (${code})` : ""}`);
    throw new AppError("MAIL_FAILED", fail(sendErrorReason(e)));
  } finally {
    if (!transport) t.close?.();
  }
  return { to: u.contactEmail };
}
