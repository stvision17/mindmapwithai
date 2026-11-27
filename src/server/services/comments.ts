import { and, asc, eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { comment, user } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { can, getMapAccess, type Action, type MapAccess } from "@/server/authz/permissions";

export type CommentRow = typeof comment.$inferSelect;
export type CommentWithAuthor = CommentRow & { nickname: string };

export const COMMENT_MAX = 2000;

async function requireAccess(db: DB, userId: string, mapId: string, action: Action): Promise<MapAccess> {
  const access = await getMapAccess(db, userId, mapId);
  if (!access) throw new AppError("FORBIDDEN", "권한이 없습니다");
  if (!can(access, action)) throw new AppError("FORBIDDEN", "권한이 없습니다");
  return access;
}

async function loadComment(db: DB, userId: string, commentId: unknown): Promise<{ row: CommentRow; access: MapAccess }> {
  if (typeof commentId !== "string" || !commentId || commentId.length > 100) throw new AppError("NOT_FOUND", "댓글을 찾을 수 없습니다");
  const [row] = await db.select().from(comment).where(eq(comment.id, commentId)).limit(1);
  if (!row) throw new AppError("NOT_FOUND", "댓글을 찾을 수 없습니다");
  const access = await getMapAccess(db, userId, row.mapId);
  if (!access) throw new AppError("NOT_FOUND", "댓글을 찾을 수 없습니다"); // don't reveal existence
  return { row, access };
}

/** Adds a comment to a node. Anyone who can see the map may comment (viewers included). */
export async function addComment(
  db: DB,
  userId: string,
  input: { mapId: string; nodeId: string; body: string },
): Promise<CommentRow> {
  const body = typeof input.body === "string" ? input.body.trim() : "";
  if (!body) throw new AppError("VALIDATION", "댓글 내용을 입력해 주세요");
  if (body.length > COMMENT_MAX) throw new AppError("VALIDATION", `댓글은 ${COMMENT_MAX}자 이하로 써 주세요`);
  if (typeof input.nodeId !== "string" || !input.nodeId || input.nodeId.length > 100) {
    throw new AppError("VALIDATION", "노드를 선택해 주세요");
  }
  if (typeof input.mapId !== "string" || !input.mapId) throw new AppError("VALIDATION", "잘못된 요청입니다");
  await requireAccess(db, userId, input.mapId, "comment");
  const [row] = await db.insert(comment).values({ mapId: input.mapId, nodeId: input.nodeId, userId, body }).returning();
  return row;
}

/** All comments of a map, oldest first, with the author's nickname. */
export async function listComments(db: DB, userId: string, mapId: string): Promise<CommentWithAuthor[]> {
  await requireAccess(db, userId, mapId, "view");
  const rows = await db
    .select({ c: comment, nickname: user.name })
    .from(comment)
    .innerJoin(user, eq(user.id, comment.userId))
    .where(eq(comment.mapId, mapId))
    .orderBy(asc(comment.createdAt), asc(comment.id));
  return rows.map((r) => ({ ...r.c, nickname: r.nickname }));
}

/** Marks a comment resolved (or reopens it with `resolved=false`). Author or anyone who can edit. */
export async function resolveComment(db: DB, userId: string, commentId: string, resolved = true): Promise<CommentRow> {
  const { row, access } = await loadComment(db, userId, commentId);
  if (row.userId !== userId && !can(access, "edit")) throw new AppError("FORBIDDEN", "권한이 없습니다");
  const [updated] = await db
    .update(comment)
    .set({ resolvedAt: resolved ? new Date() : null })
    .where(and(eq(comment.id, row.id)))
    .returning();
  return updated;
}

/** Deletes a comment. Author, project owner or admin. */
export async function deleteComment(db: DB, userId: string, commentId: string): Promise<void> {
  const { row, access } = await loadComment(db, userId, commentId);
  if (row.userId !== userId && !access.isAdmin && access.projectRole !== "owner") {
    throw new AppError("FORBIDDEN", "권한이 없습니다");
  }
  await db.delete(comment).where(eq(comment.id, row.id));
}
