import { desc, eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { project, user } from "@/server/db/schema";

export type Project = typeof project.$inferSelect;
export type AdminProjectRow = Project & { ownerName: string | null };

/** Admin view: every project (including personal and soft-deleted), newest first. */
export async function listAllProjects(db: DB): Promise<AdminProjectRow[]> {
  return db
    .select({
      id: project.id,
      name: project.name,
      isPersonal: project.isPersonal,
      createdBy: project.createdBy,
      createdAt: project.createdAt,
      deletedAt: project.deletedAt,
      ownerName: user.username,
    })
    .from(project)
    .leftJoin(user, eq(user.id, project.createdBy))
    .orderBy(desc(project.createdAt));
}
