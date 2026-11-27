import type { DB } from "@/server/db/client";
import { user, project, projectMember, map } from "@/server/db/schema";

export async function createUser(
  db: DB,
  o: { username: string; role?: "user" | "admin"; status?: "pending" | "active" },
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
