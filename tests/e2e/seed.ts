import type { DB } from "@/server/db/client";
import { createAuth } from "@/server/auth/auth";
import { createActiveUser } from "@/server/services/accounts";

/** Test-only credentials; specs import these to log in. */
export const E2E_USERS = {
  admin: { username: "e2e_admin", nickname: "관리자", password: "e2e-admin-pass-1", role: "admin" as const },
  alice: { username: "e2e_alice", nickname: "앨리스", password: "e2e-alice-pass-1", role: "user" as const },
  bob: { username: "e2e_bob", nickname: "밥", password: "e2e-bob-pass-1", role: "user" as const },
};

export const E2E_AUTH_SECRET = "e2e-only-secret-e2e-only-secret-0123456789";

export async function seedUsers(db: DB) {
  const auth = createAuth(db, { secret: E2E_AUTH_SECRET, baseURL: "http://localhost:9194" });
  for (const u of Object.values(E2E_USERS)) {
    await createActiveUser(
      db,
      auth,
      { username: u.username, nickname: u.nickname, password: u.password },
      { role: u.role },
    );
  }
}
