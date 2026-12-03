import { beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { createTestDb } from "../helpers/testDb";
import type { DB } from "@/server/db/client";
import { apiToken, map, mcpSnapshot, project, user } from "@/server/db/schema";
import { createAuth } from "@/server/auth/auth";
import { changeOwnPassword, createActiveUser, resetPassword, setBanned, signUp } from "@/server/services/accounts";
import { assertBotReusable } from "@/server/services/bot";
import { deleteToken, issueToken, listTokens, resolveToken } from "@/server/services/apiTokens";

let db: DB;
let n = 0;

beforeAll(async () => {
  db = await createTestDb();
});

async function newUser() {
  const auth = createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:9194" });
  const { userId } = await createActiveUser(db, auth, { username: `tok_user${++n}`, password: "password-1234", nickname: "t" });
  return userId;
}

describe("apiTokens", () => {
  it("issues, lists (without hash) and deletes", async () => {
    const u = await newUser();
    const t = await issueToken(db, u, "내 노트북");
    expect(t.token.startsWith("smm_")).toBe(true);
    const list = await listTokens(db, u);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: t.id, name: "내 노트북" });
    expect(list[0]).not.toHaveProperty("tokenHash");
    expect(JSON.stringify(list)).not.toContain(t.token);
    await deleteToken(db, u, t.id);
    expect(await listTokens(db, u)).toHaveLength(0);
  });

  it("stores only the sha-256 hash", async () => {
    const u = await newUser();
    const t = await issueToken(db, u, "x");
    const [row] = await db.select().from(apiToken).where(eq(apiToken.id, t.id));
    expect(row.tokenHash).toBe(createHash("sha256").update(t.token).digest("hex"));
    expect(row.tokenHash).not.toBe(t.token);
    expect(t.token.startsWith(row.prefix)).toBe(true);
    expect(row.prefix).not.toBe(t.token);
  });

  it("rejects a 6th token with LIMIT", async () => {
    const u = await newUser();
    for (let i = 0; i < 5; i++) await issueToken(db, u, `t${i}`);
    await expect(issueToken(db, u, "6")).rejects.toMatchObject({ code: "LIMIT" });
  });

  it("validates the name", async () => {
    const u = await newUser();
    await expect(issueToken(db, u, "  ")).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("resolves a valid token and touches last_used_at at most once a minute", async () => {
    const u = await newUser();
    const t = await issueToken(db, u, "x");
    expect(await resolveToken(db, t.token)).toEqual({ tokenId: t.id, userId: u });
    const [a] = await db.select().from(apiToken).where(eq(apiToken.id, t.id));
    expect(a.lastUsedAt).not.toBeNull();
    await resolveToken(db, t.token);
    const [b] = await db.select().from(apiToken).where(eq(apiToken.id, t.id));
    expect(b.lastUsedAt!.getTime()).toBe(a.lastUsedAt!.getTime());
    await db.update(apiToken).set({ lastUsedAt: new Date(Date.now() - 120_000) }).where(eq(apiToken.id, t.id));
    await resolveToken(db, t.token);
    const [c] = await db.select().from(apiToken).where(eq(apiToken.id, t.id));
    expect(c.lastUsedAt!.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it("returns null for wrong, deleted, banned, inactive and must-change-password", async () => {
    expect(await resolveToken(db, "smm_nope")).toBeNull();
    expect(await resolveToken(db, "")).toBeNull();
    const u = await newUser();
    const t = await issueToken(db, u, "x");
    await db.update(user).set({ banned: true }).where(eq(user.id, u));
    expect(await resolveToken(db, t.token)).toBeNull();
    await db.update(user).set({ banned: false, status: "pending" }).where(eq(user.id, u));
    expect(await resolveToken(db, t.token)).toBeNull();
    await db.update(user).set({ status: "active", mustChangePassword: true }).where(eq(user.id, u));
    expect(await resolveToken(db, t.token)).toBeNull();
    await db.update(user).set({ mustChangePassword: false }).where(eq(user.id, u));
    expect(await resolveToken(db, t.token)).not.toBeNull();
    await deleteToken(db, u, t.id);
    expect(await resolveToken(db, t.token)).toBeNull();
  });

  it("deleting another user's token is NOT_FOUND", async () => {
    const a = await newUser();
    const b = await newUser();
    const t = await issueToken(db, a, "x");
    await expect(deleteToken(db, b, t.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await listTokens(db, a)).toHaveLength(1);
  });

  it("deleting a token removes its mcp_snapshot rows", async () => {
    const u = await newUser();
    const t = await issueToken(db, u, "x");
    const [p] = await db.insert(project).values({ name: "p", createdBy: u }).returning();
    const [m] = await db.insert(map).values({ projectId: p.id, title: "m", createdBy: u }).returning();
    await db.insert(mcpSnapshot).values({ tokenId: t.id, mapId: m.id, outline: { a: 1 } });
    await deleteToken(db, u, t.id);
    expect(await db.select().from(mcpSnapshot).where(eq(mcpSnapshot.tokenId, t.id))).toHaveLength(0);
  });
});

describe("token revocation on credential change", () => {
  const auth = () => createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:9194" });

  it("changeOwnPassword revokes tokens", async () => {
    const u = await newUser();
    const t = await issueToken(db, u, "x");
    await changeOwnPassword(db, auth(), u, "password-1234", "password-5678");
    expect(await resolveToken(db, t.token)).toBeNull();
    expect(await listTokens(db, u)).toHaveLength(0);
  });

  it("resetPassword revokes tokens even after the flag is cleared", async () => {
    const u = await newUser();
    const t = await issueToken(db, u, "x");
    await resetPassword(db, auth(), u, u);
    await db.update(user).set({ mustChangePassword: false }).where(eq(user.id, u));
    expect(await resolveToken(db, t.token)).toBeNull();
  });

  it("banning revokes tokens even after unban", async () => {
    const u = await newUser();
    const admin = await newUser();
    const t = await issueToken(db, u, "x");
    await setBanned(db, auth(), admin, u, true, "r");
    await setBanned(db, auth(), admin, u, false);
    expect(await resolveToken(db, t.token)).toBeNull();
  });

  it("rejects malformed tokens early", async () => {
    expect(await resolveToken(db, "x".repeat(47))).toBeNull();
    expect(await resolveToken(db, "smm_short")).toBeNull();
  });
});

describe("bot account", () => {
  const ok = { role: "user", banned: false, status: "active", mustChangePassword: false };
  it("username claude is reserved at signup", async () => {
    const a = createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:9194" });
    await expect(signUp(db, a, { username: "claude", password: "password-1234", nickname: "c" })).rejects.toMatchObject({ code: "USERNAME_TAKEN" });
    await expect(signUp(db, a, { username: "claude", password: "password-1234", nickname: "c", inviteToken: "whatever" })).rejects.toMatchObject({ code: "USERNAME_TAKEN" });
  });
  it("guard refuses admin, refuses without --reuse, accepts user with --reuse", () => {
    expect(() => assertBotReusable({ ...ok, role: "admin" }, true)).toThrow();
    expect(() => assertBotReusable({ ...ok, banned: true }, true)).toThrow();
    expect(() => assertBotReusable({ ...ok, status: "pending" }, true)).toThrow();
    expect(() => assertBotReusable({ ...ok, mustChangePassword: true }, true)).toThrow();
    expect(() => assertBotReusable(ok, false)).toThrow("--reuse");
    expect(() => assertBotReusable(ok, true)).not.toThrow();
  });
  it("guard accepts a master admin with --reuse, still refuses a non-master admin", () => {
    expect(() => assertBotReusable({ ...ok, role: "admin", isMaster: true }, true)).not.toThrow();
    expect(() => assertBotReusable({ ...ok, role: "admin", isMaster: false }, true)).toThrow();
    expect(() => assertBotReusable({ ...ok, role: "admin", isMaster: true }, false)).toThrow("--reuse");
    expect(() => assertBotReusable({ ...ok, role: "admin", isMaster: true, banned: true }, true)).toThrow();
  });
});
