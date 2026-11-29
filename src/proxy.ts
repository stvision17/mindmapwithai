import { NextResponse, type NextRequest } from "next/server";
import { getSessionUser } from "@/server/auth/session";
import { allowedWriteOrigins, isCrossSiteApiWrite } from "@/server/csrf";

// Next 16 renamed the `middleware` file convention to `proxy`.
// /api/calendar: calendar apps cannot log in; the secret token in the path is checked by the route.
// WARNING: every route under /api/calendar/ skips the session gate below and must authenticate
// by feed token itself (resolveFeed). Never put a session-only route under this prefix.
const PUBLIC = ["/login", "/signup", "/invite", "/api/auth", "/api/account/signup", "/api/account/logout", "/api/health", "/api/calendar"];
const isUnder = (p: string, base: string) => p === base || p.startsWith(base + "/");

// Redirects go to the configured public origin (APP_URL), never to the request's Host /
// X-Forwarded-* headers, which any client can forge. Without APP_URL (local dev only — server.ts
// refuses to start in production without it) the request URL Next built is used.
function redirectTo(req: NextRequest, path: string) {
  return NextResponse.redirect(new URL(path, process.env.APP_URL || req.nextUrl.origin));
}

export async function proxy(req: NextRequest) {
  const path = req.nextUrl.pathname;
  // CSRF: before the public-path shortcut, so logout and signup are covered too.
  const crossSite = isCrossSiteApiWrite(
    {
      method: req.method,
      path,
      origin: req.headers.get("origin"),
      secFetchSite: req.headers.get("sec-fetch-site"),
    },
    allowedWriteOrigins(process.env.APP_URL, process.env.NODE_ENV),
  );
  if (crossSite) {
    return Response.json({ code: "FORBIDDEN", message: "CROSS_ORIGIN_REQUEST" }, { status: 403 });
  }
  if (PUBLIC.some((b) => isUnder(path, b))) return NextResponse.next();

  const isApi = isUnder(path, "/api");
  const me = await getSessionUser(req.headers);
  if (!me) {
    return isApi
      ? Response.json({ code: "UNAUTHORIZED", message: "UNAUTHORIZED" }, { status: 401 })
      : redirectTo(req, "/login");
  }
  if (me.mustChangePassword && !isUnder(path, "/change-password") && !isUnder(path, "/api/account/change-password")) {
    return isApi
      ? Response.json({ code: "PASSWORD_CHANGE_REQUIRED", message: "PASSWORD_CHANGE_REQUIRED" }, { status: 403 })
      : redirectTo(req, "/change-password");
  }
  if ((isUnder(path, "/admin") || isUnder(path, "/api/admin")) && me.role !== "admin") {
    return isApi
      ? Response.json({ code: "FORBIDDEN", message: "FORBIDDEN" }, { status: 403 })
      : redirectTo(req, "/");
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)"],
};
