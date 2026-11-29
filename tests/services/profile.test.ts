import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb } from "../helpers/testDb";
import { createUser } from "../helpers/fixtures";
import type { DB } from "@/server/db/client";
import { user } from "@/server/db/schema";
import { getProfile, updateProfile } from "@/server/services/accounts";

let db: DB;
beforeAll(async () => {
  db = await createTestDb();
});

describe("profile", () => {
  it("updates theme, nickname and contacts", async () => {
    const u = await createUser(db, { username: "prof_a" });
    await updateProfile(db, u.id, { theme: "mix", nickname: "  새 이름 ", contactEmail: "a@b.co", phone: "010-1234" });
    const [row] = await db.select().from(user).where(eq(user.id, u.id));
    expect(row).toMatchObject({ theme: "mix", name: "새 이름", contactEmail: "a@b.co", phone: "010-1234" });
    expect(await getProfile(db, u.id)).toMatchObject({ username: "prof_a", nickname: "새 이름", theme: "mix" });
  });

  it("blank contacts are cleared, omitted fields untouched", async () => {
    const u = await createUser(db, { username: "prof_b" });
    await updateProfile(db, u.id, { contactEmail: "x@y.co", phone: "1" });
    await updateProfile(db, u.id, { contactEmail: " ", theme: "white" });
    const [row] = await db.select().from(user).where(eq(user.id, u.id));
    expect(row.contactEmail).toBeNull();
    expect(row.phone).toBe("1");
  });

  it.each(["white", "dark", "mix"] as const)("accepts theme %s", async (theme) => {
    const u = await createUser(db, { username: `prof_t_${theme}` });
    await updateProfile(db, u.id, { theme });
    expect((await getProfile(db, u.id)).theme).toBe(theme);
  });

  it.each(["default", "kids"])("rejects the retired theme %s", async (theme) => {
    const u = await createUser(db, { username: `prof_old_${theme}` });
    await expect(updateProfile(db, u.id, { theme: theme as never })).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("rejects bad theme, nickname and email", async () => {
    const u = await createUser(db, { username: "prof_c" });
    await expect(updateProfile(db, u.id, { theme: "neon" as never })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(updateProfile(db, u.id, { nickname: " " })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(updateProfile(db, u.id, { nickname: "x".repeat(41) })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(updateProfile(db, u.id, { contactEmail: "nope" })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(updateProfile(db, u.id, { phone: "x".repeat(41) })).rejects.toMatchObject({ code: "VALIDATION" });
  });
});

describe("profile theme normalisation", () => {
  it("getProfile maps retired or unknown stored themes to white", async () => {
    const u = await createUser(db, { username: "prof_norm" });
    await db.update(user).set({ theme: "kids" as never }).where(eq(user.id, u.id));
    expect((await getProfile(db, u.id)).theme).toBe("white");
  });
});
