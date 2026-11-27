import { describe, expect, it } from "vitest";
import { createAuth } from "@/server/auth/auth";
import { getSessionUserWith } from "@/server/auth/session";
import { createActiveUser } from "@/server/services/accounts";
import { createTestDb } from "../helpers/testDb";

const APP_URL = "https://stvision.example:9094";

/** Production runs behind the NAS on https: cookies are Secure + __Secure- prefixed and still work. */
describe("https APP_URL session cookies", () => {
  it("sets Secure __Secure- cookies that authenticate and sign out", async () => {
    const db = await createTestDb();
    const auth = createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: APP_URL });
    await createActiveUser(db, auth, { username: "sec_user", nickname: "s", password: "password-1234" });

    const res = await auth.handler(
      new Request(`${APP_URL}/api/auth/sign-in/username`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: APP_URL, "x-mindmap-client-ip": "198.51.100.1" },
        body: JSON.stringify({ username: "sec_user", password: "password-1234" }),
      }),
    );
    expect(res.status).toBe(200);
    const setCookies = res.headers.getSetCookie();
    const session = setCookies.find((c) => c.includes("session_token="));
    expect(session).toBeDefined();
    expect(session!.startsWith("__Secure-")).toBe(true);
    expect(session).toMatch(/;\s*Secure/i);
    expect(session).toMatch(/;\s*HttpOnly/i);

    const cookie = setCookies.map((c) => c.split(";")[0]).join("; ");
    const me = await getSessionUserWith(auth, new Headers({ cookie }));
    expect(me?.username).toBe("sec_user");

    const out = await auth.api.signOut({ headers: new Headers({ cookie, origin: APP_URL }), asResponse: true });
    const cleared = out.headers.getSetCookie().find((c) => c.includes("session_token="));
    expect(cleared?.startsWith("__Secure-")).toBe(true);
    expect(cleared).toMatch(/Max-Age=0/i);
  });
});
