import { EventEmitter } from "node:events";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { createTestDb } from "../helpers/testDb";
import type { DB } from "@/server/db/client";
import { createAuth, type Auth } from "@/server/auth/auth";
import { createActiveUser } from "@/server/services/accounts";
import { meeting, projectMember } from "@/server/db/schema";
import { createProjectFor, grantFeatures } from "../helpers/fixtures";
import { createMeeting } from "@/server/meetings/service";
import { createFakeSttClient } from "@/server/meetings/stt-client";
import { GET as audioGET } from "@/app/api/meetings/[id]/audio/route";
import { GET as eventsGET } from "@/app/api/meetings/[id]/events/route";
import { POST as warmPOST } from "@/app/api/meetings/warm/route";
import { resetWarmLimiter, WARM_LIMIT } from "@/server/meetings/warm";

let db: DB;
let auth: Auth;
let meetingId: string;
const cookies: Record<string, string> = {};
const saved = { fake: process.env.STT_FAKE };

const cookieOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

beforeAll(async () => {
  process.env.STT_FAKE = "1"; // meetings on
  db = await createTestDb();
  auth = createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:9194" });
  const ids: Record<string, string> = {};
  for (const name of ["mt_owner", "mt_viewer", "mt_stranger"]) {
    ids[name] = (await createActiveUser(db, auth, { username: name, password: "password-1234", nickname: name })).userId;
    await grantFeatures(db, ids[name]);
  }
  globalThis.__mindmapRuntime = { events: new EventEmitter(), collab: null, db, stt: createFakeSttClient() } as never;
  globalThis.__mindmapAuth = auth;
  const p = await createProjectFor(db, ids.mt_owner, "회의 프로젝트");
  // the viewer's only membership is the viewer role (its own personal project membership is removed)
  await db.delete(projectMember).where(eq(projectMember.userId, ids.mt_viewer));
  await db.insert(projectMember).values({ projectId: p.id, userId: ids.mt_viewer, role: "viewer" });
  const owner = { id: ids.mt_owner, username: "mt_owner", nickname: "mt_owner", role: "user" as const, mustChangePassword: false, theme: "white" as const };
  meetingId = (await createMeeting(db, owner, { projectId: p.id, title: "회의", source: "live", attendees: [] })).id;
  for (const name of Object.keys(ids)) {
    cookies[name] = cookieOf(await auth.api.signInUsername({ body: { username: name, password: "password-1234" }, asResponse: true }));
  }
});

afterAll(() => {
  if (saved.fake === undefined) delete process.env.STT_FAKE;
  else process.env.STT_FAKE = saved.fake;
});

const audio = (who: string) =>
  audioGET(new Request(`http://localhost:9194/api/meetings/${meetingId}/audio?startMs=0&endMs=3000`, { headers: { cookie: cookies[who] } }), {
    params: Promise.resolve({ id: meetingId }),
  });
const warm = (who: string, body: unknown = { meetingId }) =>
  warmPOST(
    new Request("http://localhost:9194/api/meetings/warm", {
      method: "POST",
      headers: { cookie: cookies[who], "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

describe("meeting audio and warm routes: access", () => {
  it("a non-member gets NOT_FOUND from /audio; a member without audio gets NOT_FOUND for the missing file only", async () => {
    const r = await audio("mt_stranger");
    expect(r.status).toBe(404);
    expect((await r.json()).message).toBe("회의를 찾을 수 없습니다");
    const v = await audio("mt_viewer");
    expect(v.status).toBe(404);
    expect((await v.json()).message).toBe("녹음 파일을 찾을 수 없어요");
  });

  it("/warm needs a meetingId the caller can manage: none → VALIDATION, stranger → NOT_FOUND, viewer → FORBIDDEN", async () => {
    resetWarmLimiter();
    expect((await warm("mt_owner", {})).status).toBe(400);
    expect((await warm("mt_owner", { meetingId: 5 })).status).toBe(400);
    expect((await warm("mt_stranger")).status).toBe(404);
    expect((await warm("mt_viewer")).status).toBe(403);
    const ok = await warm("mt_owner");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ sttUp: true });
  });

  it("/warm loads the model only for a live meeting that is ready or recording; sttUp is answered either way", async () => {
    resetWarmLimiter();
    let warms = 0;
    const base = createFakeSttClient();
    globalThis.__mindmapRuntime = { ...globalThis.__mindmapRuntime, stt: { ...base, warm: async () => void warms++ } } as never;
    expect((await warm("mt_owner")).status).toBe(200); // live, ready
    expect(warms).toBe(1);
    await db.update(meeting).set({ status: "recording" }).where(eq(meeting.id, meetingId));
    await warm("mt_owner");
    expect(warms).toBe(2);
    await db.update(meeting).set({ status: "done" }).where(eq(meeting.id, meetingId));
    const done = await warm("mt_owner");
    expect(await done.json()).toEqual({ sttUp: true }); // 「받아쓰기 요청」 still learns whether the STT PC is up
    expect(warms).toBe(2);
    await db.update(meeting).set({ status: "ready", source: "upload" }).where(eq(meeting.id, meetingId));
    await warm("mt_owner");
    expect(warms).toBe(2);
    await db.update(meeting).set({ status: "ready", source: "live" }).where(eq(meeting.id, meetingId));
  });

  it("/warm is rate-limited per user and meeting (429 past the limit)", async () => {
    resetWarmLimiter();
    for (let i = 0; i < WARM_LIMIT; i++) expect((await warm("mt_owner")).status).toBe(200);
    const r = await warm("mt_owner");
    expect(r.status).toBe(429);
    expect((await r.json()).code).toBe("RATE_LIMITED");
    resetWarmLimiter();
  });
});

const events = (who: string, ctl?: AbortController) =>
  eventsGET(
    new Request(`http://localhost:9194/api/meetings/${meetingId}/events`, { headers: { cookie: cookies[who] }, signal: ctl?.signal }),
    { params: Promise.resolve({ id: meetingId }) },
  );

/** Reads SSE text until `pred` holds or the stream ends; `done` tells which. */
async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, pred: (text: string) => boolean) {
  const dec = new TextDecoder();
  let text = "";
  for (;;) {
    const r = await reader.read();
    if (r.done) return { text, done: true };
    text += dec.decode(r.value);
    if (pred(text)) return { text, done: false };
  }
}

describe("meeting events stream: access", () => {
  afterEach(() => vi.useRealTimers());

  it("a non-member gets 404 when opening the stream (M-3)", async () => {
    const r = await events("mt_stranger");
    expect(r.status).toBe(404);
    expect((await r.json()).message).toBe("회의를 찾을 수 없습니다");
  });

  it("access is re-checked every 60 s: a removed member gets a final `gone` event and the stream closes; a member's stays open (I-4)", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const [p] = await db.select({ projectId: meeting.projectId }).from(meeting).where(eq(meeting.id, meetingId));
    const leaver = (await createActiveUser(db, auth, { username: "mt_leaver", password: "password-1234", nickname: "mt_leaver" })).userId;
    await db.insert(projectMember).values({ projectId: p.projectId, userId: leaver, role: "viewer" });
    cookies.mt_leaver = cookieOf(await auth.api.signInUsername({ body: { username: "mt_leaver", password: "password-1234" }, asResponse: true }));

    const keep = new AbortController();
    const ownerRes = await events("mt_owner", keep);
    const leaverRes = await events("mt_leaver");
    expect(leaverRes.status).toBe(200);
    const own = ownerRes.body!.getReader();
    const lv = leaverRes.body!.getReader();
    expect((await readUntil(lv, (t) => t.includes('"type":"status"'))).done).toBe(false);
    expect((await readUntil(own, (t) => t.includes('"type":"status"'))).done).toBe(false);

    await vi.advanceTimersByTimeAsync(59_000);
    await db.delete(projectMember).where(and(eq(projectMember.userId, leaver), eq(projectMember.projectId, p.projectId)));
    await vi.advanceTimersByTimeAsync(1_000);

    const end = await readUntil(lv, () => false);
    expect(end.done).toBe(true);
    expect(end.text).toContain('data: {"type":"gone"}');
    // the owner's stream got its heartbeats and is still open
    const still = await readUntil(own, (t) => t.includes(": hb"));
    expect(still.done).toBe(false);
    keep.abort();
    expect((await readUntil(own, () => false)).done).toBe(true);
  });
});
