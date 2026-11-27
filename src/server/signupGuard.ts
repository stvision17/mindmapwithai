import { CLIENT_IP_HEADER } from "@/server/clientIp";
import { AppError } from "@/server/errors";

/**
 * Per-client-IP limit on POST /api/account/signup (default 5 per hour). Keyed on the address
 * server.ts resolved from the TCP peer / trusted proxy (CLIENT_IP_HEADER), never on a raw
 * X-Forwarded-For. Every attempt counts, successful or not. In-memory: a restart resets it.
 */
export interface SignupLimiter {
  readonly max: number;
  readonly windowMs: number;
  /** Records an attempt; false when the client already used up its window. */
  hit(key: string, now?: number): boolean;
}

const envInt = (v: string | undefined, fallback: number) => {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export function createSignupLimiter(o: { max?: number; windowMs?: number } = {}): SignupLimiter {
  const max = o.max ?? envInt(process.env.SIGNUP_RATE_LIMIT_MAX, 5);
  const windowMs = o.windowMs ?? envInt(process.env.SIGNUP_RATE_LIMIT_WINDOW_MIN, 60) * 60_000;
  const hits = new Map<string, number[]>();
  let lastPrune = 0;
  return {
    max,
    windowMs,
    hit(key, now = Date.now()) {
      if (now - lastPrune > windowMs) {
        lastPrune = now;
        for (const [k, ts] of hits) if (!ts.some((t) => now - t < windowMs)) hits.delete(k);
      }
      const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
      if (recent.length >= max) {
        hits.set(key, recent);
        return false;
      }
      recent.push(now);
      hits.set(key, recent);
      return true;
    },
  };
}

declare global {
  var __mindmapSignupLimiter: SignupLimiter | undefined;
}

/** Per-process limiter on globalThis (the custom server and Next bundles may load this module twice). */
export const getSignupLimiter = () => (globalThis.__mindmapSignupLimiter ??= createSignupLimiter());

/** Throws RATE_LIMITED (429) when this client sent too many signups. Off with AUTH_RATE_LIMIT=off (e2e). */
export function enforceSignupRate(headers: Headers, limiter: SignupLimiter = getSignupLimiter()): void {
  if (process.env.AUTH_RATE_LIMIT === "off") return;
  const ip = headers.get(CLIENT_IP_HEADER) || "unknown";
  if (!limiter.hit(ip)) {
    throw new AppError("RATE_LIMITED", "가입 신청이 너무 많습니다. 잠시 후 다시 시도하세요");
  }
}
