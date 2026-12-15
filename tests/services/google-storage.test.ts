import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { storageConnection, user } from "@/server/db/schema";
import { seal } from "@/server/crypto/secretBox";
import { authUrl, download, exchangeCode, googleConfigured, setGoogleFetch } from "@/server/storage/google";
import { accessTokenFor } from "@/server/storage/connections";
import { createTestDb } from "../helpers/testDb";
import { createUser } from "../helpers/fixtures";
import { fakeGoogle } from "../helpers/fakeGoogle";

const ENV = { GOOGLE_CLIENT_ID: "cid.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "csecret", GOOGLE_API_KEY: "key", GOOGLE_APP_ID: "123", STORAGE_SECRET: "s3cret", APP_URL: "https://mindmap.example" };
const saved: Record<string, string | undefined> = {};
let g: ReturnType<typeof fakeGoogle>;

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  g = fakeGoogle();
  setGoogleFetch(g.fetch);
});
afterEach(() => {
  for (const k of Object.keys(ENV)) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  setGoogleFetch(null);
});

describe("Google client", () => {
  it("is configured only with every setting", () => {
    expect(googleConfigured()).toBe(true);
    delete process.env.GOOGLE_API_KEY;
    expect(googleConfigured()).toBe(false);
  });

  it("asks for drive.file offline with PKCE and our callback", () => {
    const u = new URL(authUrl({ state: "st", codeChallenge: "ch" }));
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(u.searchParams.get("scope")!.split(" ").sort()).toEqual(["email", "https://www.googleapis.com/auth/drive.file", "openid"]);
    expect(u.searchParams.get("access_type")).toBe("offline");
    expect(u.searchParams.get("prompt")).toBe("consent");
    expect(u.searchParams.get("code_challenge")).toBe("ch");
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("redirect_uri")).toBe("https://mindmap.example/api/storage/google/callback");
  });

  it("exchanges a code for tokens and the account email", async () => {
    expect(await exchangeCode("code", "verifier")).toEqual({ refreshToken: "refresh-1", accessToken: "access-1", expiresIn: 3600, email: "kim@example.com", sub: "google-sub-1" });
  });

  it("exports Google documents as docx; other files come as they are; big files stop at the limit", async () => {
    g.add({ id: "doc1234567890", name: "회의 안건", mimeType: "application/vnd.google-apps.document", bytes: new Uint8Array() });
    const d = await download("tok", "doc1234567890", 9_000_000);
    expect(d.name).toBe("회의 안건.docx");
    expect(Buffer.from(d.bytes).toString()).toContain("wordprocessingml");
    g.add({ id: "pdf1234567890", name: "a.md", mimeType: "text/markdown", bytes: new TextEncoder().encode("# hi") });
    expect(Buffer.from((await download("tok", "pdf1234567890", 9_000_000)).bytes).toString()).toBe("# hi");
    g.add({ id: "big1234567890", name: "big.bin", mimeType: "application/octet-stream", bytes: new Uint8Array(10_000_000) });
    await expect(download("tok", "big1234567890", 9_000_000)).rejects.toThrow("파일이 너무 커요 (최대 9MB)");
  });
});

describe("access tokens of a connection", () => {
  let db: DB;
  let ownerId: string;
  beforeEach(async () => {
    db = await createTestDb();
    ownerId = (await createUser(db, { username: `kim_${Math.random().toString(36).slice(2, 6)}` })).id;
    await db.update(user).set({ name: "김철수" }).where(eq(user.id, ownerId));
  });
  const connect = async (expiresAt: Date, status: "ok" | "retired" = "ok") =>
    (
      await db
        .insert(storageConnection)
        .values({ provider: "google", ownerUserId: ownerId, accountEmail: "kim@example.com", refreshToken: seal("refresh-1"), accessToken: seal("access-1"), accessExpiresAt: expiresAt, status })
        .returning()
    )[0];

  it("uses a fresh token as it is and refreshes an expired one, storing it sealed", async () => {
    const fresh = await connect(new Date(Date.now() + 3_600_000));
    expect(await accessTokenFor(db, fresh.id)).toBe("access-1");
    const old = await connect(new Date(Date.now() - 1000), "retired");
    expect(await accessTokenFor(db, old.id)).toBe("access-2");
    const [row] = await db.select().from(storageConnection).where(eq(storageConnection.id, old.id));
    expect(row.accessToken!.startsWith("v1.")).toBe(true);
    expect(row.accessExpiresAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it("a revoked grant marks the connection broken and names who connected it", async () => {
    g.state.revoked = true;
    const c = await connect(new Date(Date.now() - 1000));
    await expect(accessTokenFor(db, c.id)).rejects.toMatchObject({ code: "CONFLICT", message: "저장소 연결이 끊겼어요 — 김철수님이 다시 연결하거나 다른 사람이 연결해 주세요" });
    const [row] = await db.select().from(storageConnection).where(eq(storageConnection.id, c.id));
    expect(row.status).toBe("broken");
  });
});
