import { beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb } from "../helpers/testDb";
import type { DB } from "@/server/db/client";
import { map, mapMember, project, projectMember } from "@/server/db/schema";
import { approveUser } from "@/server/services/accounts";
import {
  createProject,
  ensurePersonalProject,
  getProjectRole,
  leaveProject,
  listDeletedProjects,
  listProjectsForUser,
  reassignOwner,
  removeMember,
  restoreProject,
  setMemberRole,
  softDeleteProject,
  transferOwnership,
} from "@/server/services/projects";
import { onAccessChanged } from "@/server/events";
import { MEETING_AI_USER_ID } from "@/server/meetings/system-user";
import { createUser } from "../helpers/fixtures";

let db: DB;
beforeAll(async () => {
  db = await createTestDb();
});

const mk = (name: string, o: { role?: "user" | "admin"; status?: "pending" | "active" } = {}) =>
  createUser(db, { username: `${name}_${Math.random().toString(36).slice(2, 7)}`, ...o });

describe("projects", () => {
  it("approving a user creates exactly one personal project", async () => {
    const u = await mk("pend", { status: "pending" });
    const admin = await mk("adm", { role: "admin" });
    await approveUser(db, admin.id, u.id);
    await ensurePersonalProject(db, u.id);
    await ensurePersonalProject(db, u.id);
    const rows = await db.select().from(project).where(eq(project.createdBy, u.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: "개인", isPersonal: true });
    expect(await getProjectRole(db, u.id, rows[0].id)).toBe("owner");
  });

  it("co-owner has owner rights", async () => {
    const [a, b, c] = [await mk("a"), await mk("b"), await mk("c")];
    const p = await createProject(db, a.id, { name: "공동" });
    await setMemberRole(db, a.id, p.id, b.id, "owner");
    await setMemberRole(db, b.id, p.id, c.id, "editor");
    expect(await getProjectRole(db, c.id, p.id)).toBe("editor");
    expect(await getProjectRole(db, b.id, p.id)).toBe("owner");
  });

  it("setMemberRole treats meeting-ai as missing", async () => {
    const a = await mk("a");
    const p = await createProject(db, a.id, { name: "회의 AI 없음" });
    await expect(setMemberRole(db, a.id, p.id, MEETING_AI_USER_ID, "viewer")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await getProjectRole(db, MEETING_AI_USER_ID, p.id)).toBeNull();
  });

  it("transferOwnership swaps roles", async () => {
    const [a, b] = [await mk("a"), await mk("b")];
    const p = await createProject(db, a.id, { name: "이전" });
    await setMemberRole(db, a.id, p.id, b.id, "viewer");
    await transferOwnership(db, a.id, p.id, b.id);
    expect(await getProjectRole(db, a.id, p.id)).toBe("editor");
    expect(await getProjectRole(db, b.id, p.id)).toBe("owner");
  });

  it("last owner cannot leave or be demoted", async () => {
    const [a, b] = [await mk("a"), await mk("b")];
    const p = await createProject(db, a.id, { name: "마지막" });
    await setMemberRole(db, a.id, p.id, b.id, "editor");
    await expect(leaveProject(db, a.id, p.id)).rejects.toMatchObject({ code: "LAST_OWNER" });
    await expect(setMemberRole(db, a.id, p.id, a.id, "editor")).rejects.toMatchObject({ code: "LAST_OWNER" });
    await expect(removeMember(db, a.id, p.id, a.id)).rejects.toMatchObject({ code: "LAST_OWNER" });
  });

  it("editor cannot change roles", async () => {
    const [a, b, c] = [await mk("a"), await mk("b"), await mk("c")];
    const p = await createProject(db, a.id, { name: "권한" });
    await setMemberRole(db, a.id, p.id, b.id, "editor");
    await expect(setMemberRole(db, b.id, p.id, c.id, "viewer")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(removeMember(db, b.id, p.id, a.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(softDeleteProject(db, b.id, p.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("personal project cannot have members or be deleted", async () => {
    const [a, b] = [await mk("a"), await mk("b")];
    const p = await ensurePersonalProject(db, a.id);
    await expect(setMemberRole(db, a.id, p.id, b.id, "editor")).rejects.toMatchObject({ code: "PERSONAL_PROJECT" });
    await expect(softDeleteProject(db, a.id, p.id)).rejects.toMatchObject({ code: "PERSONAL_PROJECT" });
  });

  it("soft-deleted project disappears from list and can be restored", async () => {
    const a = await mk("a");
    await ensurePersonalProject(db, a.id);
    const p = await createProject(db, a.id, { name: "삭제" });
    const list1 = await listProjectsForUser(db, a.id);
    expect(list1[0].isPersonal).toBe(true);
    expect(list1.map((x) => x.id)).toContain(p.id);
    await softDeleteProject(db, a.id, p.id);
    expect((await listProjectsForUser(db, a.id)).map((x) => x.id)).not.toContain(p.id);
    expect((await listDeletedProjects(db, a.id)).map((x) => x.id)).toContain(p.id);
    expect(await getProjectRole(db, a.id, p.id)).toBeNull();
    await restoreProject(db, a.id, p.id);
    expect((await listProjectsForUser(db, a.id)).find((x) => x.id === p.id)?.myRole).toBe("owner");
  });

  it("admin reassignOwner works when owner is banned", async () => {
    const [a, b] = [await mk("a"), await mk("b")];
    const admin = await mk("adm", { role: "admin" });
    const p = await createProject(db, a.id, { name: "재지정" });
    await expect(reassignOwner(db, b.id, p.id, b.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(reassignOwner(db, admin.id, p.id, b.id)).rejects.toMatchObject({ code: "VALIDATION" });
    await setMemberRole(db, a.id, p.id, b.id, "viewer");
    await reassignOwner(db, admin.id, p.id, b.id);
    expect(await getProjectRole(db, b.id, p.id)).toBe("owner");
    const rows = await db.select().from(projectMember).where(eq(projectMember.projectId, p.id));
    expect(rows).toHaveLength(2);
  });

  it("emits access-changed for affected users", async () => {
    const [a, b] = [await mk("a"), await mk("b")];
    const p = await createProject(db, a.id, { name: "이벤트" });
    await setMemberRole(db, a.id, p.id, b.id, "editor");
    const fn = vi.fn();
    const off = onAccessChanged(fn);
    await removeMember(db, a.id, p.id, b.id);
    await softDeleteProject(db, a.id, p.id);
    off();
    expect(fn).toHaveBeenCalledWith({ userId: b.id, projectId: p.id });
    expect(fn).toHaveBeenCalledWith({ userId: a.id, projectId: p.id });
  });

  it("soft-delete and restore also notify map-only invitees", async () => {
    const [a, c] = [await mk("a"), await mk("c")];
    const p = await createProject(db, a.id, { name: "초대" });
    const [m] = await db.insert(map).values({ projectId: p.id, createdBy: a.id, title: "m" }).returning();
    await db.insert(mapMember).values({ mapId: m.id, userId: c.id, role: "viewer" });
    const fn = vi.fn();
    const off = onAccessChanged(fn);
    await softDeleteProject(db, a.id, p.id);
    expect(fn).toHaveBeenCalledWith({ userId: c.id, projectId: p.id });
    fn.mockClear();
    await restoreProject(db, a.id, p.id);
    off();
    expect(fn).toHaveBeenCalledWith({ userId: c.id, projectId: p.id });
    expect(fn).toHaveBeenCalledWith({ userId: a.id, projectId: p.id });
  });
});
