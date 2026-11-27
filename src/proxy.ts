import { NextResponse, type NextRequest } from "next/server";
import { getSessionUser } from "@/server/auth/session";

// Next 16 renamed the `middleware` file convention to `proxy`.
const PUBLIC = ["/login", "/signup", "/invite", "/api/auth", "/api/account/signup", "/api/account/logout", "/api/health"];
const isUnder = (p: string, base: string) => p === base || p.startsWith(base + "/");

// Build the redirect from the Host header: the custom server binds 0.0.0.0, so req.url may not be reachable by the browser.
function redirectTo(req: NextRequest, path: string) {
  const host = req.headers.get("host") ?? req.nextUrl.host;
  const proto = req.headers.get("x-forwarded-proto") ?? req.nextUrl.protocol.replace(":", "");
  return NextResponse.redirect(new URL(path, `${proto}://${host}`));
}

export async function proxy(req: NextRequest) {
  const path = req.nextUrl.pathname;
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
