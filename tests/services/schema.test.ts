import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDb } from "../helpers/testDb";
import { createUser, createProjectFor } from "../helpers/fixtures";

const TABLES = [
  "user", "session", "account", "verification", "project", "project_member",
  "folder", "map", "map_member", "map_favorite", "map_activity", "map_version",
  "comment", "schedule_item", "signup_invite", "ai_usage", "app_setting",
];

describe("schema", () => {
  it("creates all tables", async () => {
    const db = await createTestDb();
    const res = (await db.execute(
      sql`select table_name from information_schema.tables where table_schema = 'public'`,
    )) as unknown as { rows: { table_name: string }[] };
    const names = res.rows.map((r) => r.table_name);
    for (const t of TABLES) expect(names).toContain(t);
  });

  it("fixtures create a user and a project with owner membership", async () => {
    const db = await createTestDb();
    const u = await createUser(db, { username: "alice" });
    const p = await createProjectFor(db, u.id, "P1");
    expect(u.status).toBe("active");
    expect(p.name).toBe("P1");
  });

  it("new users default to the white theme", async () => {
    const db = await createTestDb();
    const u = await createUser(db, { username: "theme_default" });
    const res = (await db.execute(sql`select theme from "user" where id = ${u.id}`)) as unknown as { rows: { theme: string }[] };
    expect(res.rows[0].theme).toBe("white");
  });

  it("migration 0005 maps the retired default/kids themes to white", async () => {
    const db = await createTestDb();
    const a = await createUser(db, { username: "theme_old_a" });
    const b = await createUser(db, { username: "theme_old_b" });
    const c = await createUser(db, { username: "theme_old_c" });
    await db.execute(sql`update "user" set theme = 'default' where id = ${a.id}`);
    await db.execute(sql`update "user" set theme = 'kids' where id = ${b.id}`);
    await db.execute(sql`update "user" set theme = 'dark' where id = ${c.id}`);
    const file = fs.readdirSync(path.resolve(process.cwd(), "drizzle")).find((f) => f.startsWith("0005_"))!;
    const text = fs.readFileSync(path.resolve(process.cwd(), "drizzle", file), "utf8");
    for (const stmt of text.split("--> statement-breakpoint")) if (/^\s*UPDATE/i.test(stmt.trim())) await db.execute(sql.raw(stmt));
    const res = (await db.execute(sql`select id, theme from "user" where id in (${a.id}, ${b.id}, ${c.id})`)) as unknown as {
      rows: { id: string; theme: string }[];
    };
    const by = Object.fromEntries(res.rows.map((r) => [r.id, r.theme]));
    expect(by[a.id]).toBe("white");
    expect(by[b.id]).toBe("white");
    expect(by[c.id]).toBe("dark");
  });
});
