import { getAuth } from "@/server/auth/auth";

export const dynamic = "force-dynamic";

/**
 * Plain-form logout: works before the page hydrates (a native form POST), then
 * sends the browser to /login with the session cookies cleared.
 */
export async function POST(req: Request) {
  const headers = new Headers({ location: "/login" });
  try {
    const res = await getAuth().api.signOut({ headers: req.headers, asResponse: true });
    for (const c of res.headers.getSetCookie()) headers.append("set-cookie", c);
  } catch {
    // No session (already signed out): just go to the login page.
  }
  return new Response(null, { status: 303, headers });
}
