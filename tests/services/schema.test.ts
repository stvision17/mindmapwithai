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
});
