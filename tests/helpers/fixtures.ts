import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { user, project, projectMember, map } from "@/server/db/schema";

type Bundles = { ai: boolean; search: boolean; meeting: boolean; storage: boolean };
const ALL_ON: Bundles = { ai: true, search: true, meeting: true, storage: true };

/**
 * Sets a test user's paid bundles (default: all on). Real accounts start with all off (column default); tests that
 * exercise AI or meetings grant them here instead of loosening the gate.
 */
export async function grantFeatures(db: DB, userId: string, b: Partial<Bundles> = ALL_ON) {
  const set: Partial<typeof user.$inferInsert> = {};
  if (b.ai !== undefined) set.featAi = b.ai;
  if (b.search !== undefined) set.featSearch = b.search;
  if (b.storage !== undefined) set.featStorage = b.storage;
  if (b.meeting !== undefined) set.featMeeting = b.meeting;
  if (Object.keys(set).length) await db.update(user).set(set).where(eq(user.id, userId));
}

/** A test user; `features` defaults to all bundles on (pass `{ ai: false, … }` to test the gate). */
export async function createUser(
  db: DB,
  o: { username: string; role?: "user" | "admin"; status?: "pending" | "active"; features?: Partial<Bundles> },
) {
  const [u] = await db
    .insert(user)
    .values({
      id: crypto.randomUUID(),
      name: o.username,
      email: `${o.username}@users.mindmap.local`,
      username: o.username,
      displayUsername: o.username,
      role: o.role ?? "user",
      status: o.status ?? "active",
      featAi: o.features?.ai ?? true,
      featSearch: o.features?.search ?? true,
      featStorage: o.features?.storage ?? true,
      featMeeting: o.features?.meeting ?? true,
    })
    .returning();
  return u;
}

export async function createProjectFor(db: DB, ownerId: string, name: string, isPersonal = false) {
  const [p] = await db.insert(project).values({ name, createdBy: ownerId, isPersonal }).returning();
  await db.insert(projectMember).values({ projectId: p.id, userId: ownerId, role: "owner" });
  return p;
}

export async function createMapRow(db: DB, projectId: string, createdBy: string, title = "map") {
  const [m] = await db.insert(map).values({ projectId, createdBy, title }).returning();
  return m;
}
