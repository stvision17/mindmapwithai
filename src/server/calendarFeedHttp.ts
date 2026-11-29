import type { DB } from "@/server/db/client";
import { buildCalendar } from "@/lib/ics";
import { createRateLimiter } from "@/server/rateLimit";
import { feedEvents, isFeedTokenShape, resolveFeed } from "@/server/services/calendarFeed";
import { toKstDay } from "@/server/time";

export const FEED_LIMIT_PER_MINUTE = 60;
export const UNKNOWN_LIMIT_PER_MINUTE = 20;

export interface FeedHandlerDeps {
  db: () => DB;
  now?: () => number;
}

const notFound = () =>
  new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
const tooMany = (sec: number) =>
  new Response("Too many requests", {
    status: 429,
    headers: { "content-type": "text/plain; charset=utf-8", "retry-after": String(sec), "cache-control": "no-store" },
  });

/**
 * GET /api/calendar/<token>.ics. Unknown, malformed and inactive-account tokens all get the
 * same 404 and count against the client IP (20/min); a valid feed is limited to 60/min.
 * Never logs the token or the request URL.
 */
export function createFeedHandler(deps: FeedHandlerDeps) {
  const now = deps.now ?? Date.now;
  const perFeed = createRateLimiter(FEED_LIMIT_PER_MINUTE, now);
  const perIp = createRateLimiter(UNKNOWN_LIMIT_PER_MINUTE, now);
  return async (file: string, clientIp: string, appUrl: string): Promise<Response> => {
    const token = file.endsWith(".ics") ? file.slice(0, -4) : "";
    const who = isFeedTokenShape(token) ? await resolveFeed(deps.db(), token) : null;
    if (!who) {
      const r = perIp.take(clientIp || "unknown");
      return r.ok ? notFound() : tooMany(r.retryAfterSec);
    }
    const r = perFeed.take(who.userId);
    if (!r.ok) return tooMany(r.retryAfterSec);
    const events = await feedEvents(deps.db(), who.userId, toKstDay(new Date(now())), appUrl);
    return new Response(buildCalendar(events), {
      status: 200,
      headers: {
        "content-type": "text/calendar; charset=utf-8",
        "cache-control": "private, max-age=300",
        "content-disposition": 'inline; filename="stvision.ics"',
      },
    });
  };
}
