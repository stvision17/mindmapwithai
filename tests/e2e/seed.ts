import * as Y from "yjs";
import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { createPool, type DB } from "@/server/db/client";
import { map, user } from "@/server/db/schema";
import { fromOutline } from "@/lib/mindmap/outline";
import type { LayoutKind } from "@/lib/mindmap/doc";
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
  // accounts start with the paid bundles off; the e2e users exercise AI, web search and meetings
  const names = Object.values(E2E_USERS).map((u) => u.username);
  await db.update(user).set({ featAi: true, featSearch: true, featMeeting: true, featStorage: true }).where(inArray(user.username, names));
}

/**
 * Replaces a map's stored document before anyone opens it (the collab server only keeps live
 * state for open maps). For e2e fixtures the editor UI cannot make, such as a map from before
 * map shapes existed (no root layout).
 */
export async function writeMapDoc(mapId: string, outline: string, opts?: { layout?: LayoutKind }) {
  const doc = new Y.Doc();
  fromOutline(doc, outline, opts);
  const pool = createPool(process.env.E2E_DATABASE_URL ?? "postgres://postgres:postgres@localhost:54329/mindmap_e2e");
  try {
    await drizzle(pool).update(map).set({ ydoc: Buffer.from(Y.encodeStateAsUpdate(doc)) }).where(eq(map.id, mapId));
  } finally {
    await pool.end();
    doc.destroy();
  }
}
