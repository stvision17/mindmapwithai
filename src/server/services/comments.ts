import { and, asc, eq, inArray } from "drizzle-orm";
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

/** Upper bound of nodes per move request (a 가지 줄이기 branch has at most 300 nodes). */
export const COMMENT_MOVE_MAX = 600;

const nodeIdOk = (v: unknown): v is string => typeof v === "string" && !!v && v.length <= 100;

/**
 * Moves the comments of nodes that were merged away (가지 줄이기) to the surviving node:
 * every comment of `mapId` on a `from` node gets `to` as its node. Editors of the map only,
 * like any other map edit. Only this map's rows are touched; the node ids are not checked
 * against the map content (the editor calls this right after its own edit, which may not
 * have reached the server yet). Returns the number of comments moved.
 */
export async function moveComments(
  db: DB,
  userId: string,
  input: { mapId: unknown; moves: unknown },
): Promise<number> {
  if (typeof input.mapId !== "string" || !input.mapId || input.mapId.length > 100) throw new AppError("VALIDATION", "잘못된 요청입니다");
  const moves = input.moves;
  if (!Array.isArray(moves) || !moves.length) throw new AppError("VALIDATION", "옮길 댓글이 없습니다");
  const seen = new Set<string>();
  const clean: { to: string; from: string[] }[] = [];
  for (const m of moves as unknown[]) {
    const { to, from } = (m ?? {}) as { to?: unknown; from?: unknown };
    if (!nodeIdOk(to) || !Array.isArray(from) || !from.length || !from.every(nodeIdOk)) {
      throw new AppError("VALIDATION", "잘못된 요청입니다");
    }
    for (const f of from as string[]) {
      if (f === to || seen.has(f)) throw new AppError("VALIDATION", "잘못된 요청입니다");
      seen.add(f);
    }
    clean.push({ to, from: from as string[] });
  }
  for (const { to } of clean) if (seen.has(to)) throw new AppError("VALIDATION", "잘못된 요청입니다");
  if (seen.size > COMMENT_MOVE_MAX) throw new AppError("VALIDATION", "한 번에 옮길 수 있는 노드가 너무 많습니다");
  await requireAccess(db, userId, input.mapId, "edit");
  const mapId = input.mapId;
  return db.transaction(async (tx) => {
    let moved = 0;
    for (const { to, from } of clean) {
      const rows = await tx
        .update(comment)
        .set({ nodeId: to })
        .where(and(eq(comment.mapId, mapId), inArray(comment.nodeId, from)))
        .returning({ id: comment.id });
      moved += rows.length;
    }
    return moved;
  });
}
