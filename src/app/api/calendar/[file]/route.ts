import { CLIENT_IP_HEADER } from "@/server/clientIp";
import { createFeedHandler } from "@/server/calendarFeedHttp";
import { getRuntime } from "@/server/runtime";

export const dynamic = "force-dynamic";

declare global {
  var __mindmapCalendarFeed: ReturnType<typeof createFeedHandler> | undefined;
}
// One limiter state per process (route modules can be loaded more than once).
const handler = () => (globalThis.__mindmapCalendarFeed ??= createFeedHandler({ db: () => getRuntime().db }));

/** Public (calendar apps cannot log in): the secret token in the path is the credential. */
export async function GET(req: Request, ctx: { params: Promise<{ file: string }> }) {
  const { file } = await ctx.params;
  try {
    const appUrl = process.env.APP_URL || new URL(req.url).origin;
    return await handler()(file, req.headers.get(CLIENT_IP_HEADER) ?? "", appUrl);
  } catch (e) {
    // Never log req.url or the file name: they carry the token.
    console.error("> calendar feed failed:", e instanceof Error ? e.message : "error");
    return new Response("Server error", { status: 500, headers: { "cache-control": "no-store" } });
  }
}
