import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { meeting, meetingReport, storageConnection, storedFile } from "@/server/db/schema";
import { seal } from "@/server/crypto/secretBox";
import { setGoogleFetch } from "@/server/storage/google";
import { importFromDrive, importMaterialFromDrive, importAttachmentFromDrive, pickerToken, saveMinutesToDrive } from "@/server/storage/personal";
import { createMap } from "@/server/services/maps";
import { createTestDb } from "../helpers/testDb";
import { meetingFixture, newMeeting } from "../helpers/meetings";
import { fakeGoogle } from "../helpers/fakeGoogle";

const ENV = { GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "cs", GOOGLE_API_KEY: "key", GOOGLE_APP_ID: "42", STORAGE_SECRET: "s", APP_URL: "https://m.example", MEETINGS_ENABLED: "1" };
const saved: Record<string, string | undefined> = {};
let g: ReturnType<typeof fakeGoogle>;
let db: DB;
let owner: SessionUser, editor: SessionUser, viewer: SessionUser;
let projectId: string;
let dir: string;
const noAi = { api: null, cli: null };

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "personal-"));
});
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  for (const [k, v] of Object.entries({ ...ENV, FILE_DIR: dir })) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  g = fakeGoogle();
  setGoogleFetch(g.fetch);
  db = await createTestDb();
  ({ owner, editor, viewer, projectId } = await meetingFixture(db));
});
afterEach(() => {
  for (const k of [...Object.keys(ENV), "FILE_DIR"]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  setGoogleFetch(null);
});

const link = (userId: string) =>
  db.insert(storageConnection).values({
    provider: "google",
    ownerUserId: userId,
    accountEmail: "me@example.com",
    refreshToken: seal("refresh-1"),
    accessToken: seal("access-1"),
    accessExpiresAt: new Date(Date.now() + 3_600_000),
    status: "ok",
  });
const md = (id: string, text: string) => g.add({ id, name: "안건.md", mimeType: "text/markdown", bytes: new TextEncoder().encode(text) });

describe("my Google Drive", () => {
  it("the picker token needs my own connection", async () => {
    await expect(pickerToken(db, editor)).rejects.toMatchObject({ code: "CONFLICT", message: "먼저 「내 저장소」에서 구글 드라이브를 연결해 주세요" });
    await link(editor.id);
    expect(await pickerToken(db, editor)).toEqual({ accessToken: "access-1", clientId: "cid", apiKey: "key", appId: "42" });
  });

  it("a picked file becomes a material; its original goes to the project's storage (ours here)", async () => {
    await link(editor.id);
    const id = await newMeeting(db, owner, projectId, { status: "done" });
    md("abcdefghij1", "# 드라이브 안건");
    const dto = await importMaterialFromDrive(db, noAi, editor, id, "abcdefghij1");
    expect(dto).toMatchObject({ name: "안건.md", format: "md" });
    const [f] = await db.select().from(storedFile).where(eq(storedFile.id, dto.fileId!));
    expect(f.driver).toBe("local");
  });

  it("a Google document arrives as docx; a big file, a refused file and a strange id are refused", async () => {
    await link(editor.id);
    g.add({ id: "gdocabcdefg1", name: "회의안", mimeType: "application/vnd.google-apps.document", bytes: new Uint8Array() });
    expect((await importFromDrive(db, editor, "gdocabcdefg1")).name).toBe("회의안.docx");
    g.add({ id: "bigabcdefgh1", name: "big.md", mimeType: "text/markdown", bytes: new Uint8Array(12_000_000) });
    await expect(importFromDrive(db, editor, "bigabcdefgh1")).rejects.toThrow("파일이 너무 커요 (최대 9MB)");
    md("denyabcdefg1", "x");
    g.state.deny.add("denyabcdefg1");
    await expect(importFromDrive(db, editor, "denyabcdefg1")).rejects.toMatchObject({ code: "VALIDATION", message: "파일을 가져오지 못했어요" });
    await expect(importFromDrive(db, editor, "../x")).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("view access can't import: Google is never asked", async () => {
    await link(viewer.id);
    const id = await newMeeting(db, owner, projectId, { status: "done" });
    md("abcdefghij2", "x");
    const before = g.calls.length;
    await expect(importMaterialFromDrive(db, noAi, viewer, id, "abcdefghij2")).rejects.toMatchObject({ code: "FORBIDDEN" });
    const mapId = (await createMap(db, owner.id, { projectId, title: "맵", templateKey: "blank" })).id;
    await expect(importAttachmentFromDrive(db, viewer, mapId, "abcdefghij2")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(g.calls.length).toBe(before);
  });

  it("a node attachment from my drive is stored in the project's storage", async () => {
    await link(editor.id);
    const mapId = (await createMap(db, owner.id, { projectId, title: "맵", templateKey: "blank" })).id;
    g.add({ id: "csvabcdefgh1", name: "견적.csv", mimeType: "text/csv", bytes: new TextEncoder().encode("a,b") });
    expect(await importAttachmentFromDrive(db, editor, mapId, "csvabcdefgh1")).toMatchObject({ name: "견적.csv", size: 3 });
  });

  it("minutes saved to my drive land in STVISION 마인드맵/내 회의록 and leave no project record", async () => {
    await link(viewer.id);
    const id = await newMeeting(db, owner, projectId, { status: "done" });
    await db.insert(meetingReport).values({ meetingId: id, final: { summary: ["요약"], decisions: [], todos: [] } });
    await db.update(meeting).set({ title: "주간" }).where(eq(meeting.id, id));
    const r = await saveMinutesToDrive(db, viewer, id, "md");
    expect(r.webViewLink).toContain("drive.google.com");
    const up = [...g.files.values()].find((f) => f.name === "주간 회의록.md")!;
    const folder = g.files.get(up.parents[0])!;
    expect(folder.name).toBe("내 회의록");
    expect(g.files.get(folder.parents[0])!.name).toBe("STVISION 마인드맵");
    expect(await db.select().from(storedFile).where(eq(storedFile.meetingId, id))).toHaveLength(0);
  });
});
