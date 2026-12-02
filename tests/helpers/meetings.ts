import { and, asc, eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { meeting, meetingReport, meetingSegment, projectMember } from "@/server/db/schema";
import type { AiClient, AiRequest } from "@/server/ai/client";
import { createMeeting } from "@/server/meetings/service";
import { createProjectFor, createUser } from "./fixtures";

/** Shared by the meeting service tests (the older meeting-ai.test.ts keeps its own copies). */
export const meetingSession = (u: { id: string; username: string | null; name: string }): SessionUser => ({
  id: u.id, username: u.username ?? "", nickname: u.name, role: "user", mustChangePassword: false, theme: "white",
});

const tag = () => Math.random().toString(36).slice(2, 7);

/** An owner, an editor and a viewer of one project. */
export async function meetingFixture(db: DB): Promise<{ owner: SessionUser; editor: SessionUser; viewer: SessionUser; projectId: string }> {
  const owner = meetingSession(await createUser(db, { username: `own_${tag()}` }));
  const editor = meetingSession(await createUser(db, { username: `ed_${tag()}` }));
  const viewer = meetingSession(await createUser(db, { username: `vw_${tag()}` }));
  const projectId = (await createProjectFor(db, owner.id, "P")).id;
  await db.insert(projectMember).values([
    { projectId, userId: editor.id, role: "editor" },
    { projectId, userId: viewer.id, role: "viewer" },
  ]);
  return { owner, editor, viewer, projectId };
}

export async function newMeeting(
  db: DB,
  owner: SessionUser,
  projectId: string,
  o: { title?: string; source?: "live" | "upload"; status?: "recording" | "done"; mapMode?: "auto" | "manual" } = {},
) {
  const m = await createMeeting(db, owner, {
    projectId, title: o.title ?? "주간회의", source: o.source ?? "live", attendees: [{ name: "김철수" }, { name: "이영희" }], mapMode: o.mapMode,
  });
  await db.update(meeting).set({ status: o.status ?? "recording", startedAt: new Date() }).where(eq(meeting.id, m.id));
  return m.id;
}

export async function setFinals(db: DB, id: string, parts: [number, number, string, number | null][]) {
  await db.delete(meetingSegment).where(and(eq(meetingSegment.meetingId, id), eq(meetingSegment.kind, "final")));
  if (parts.length) {
    await db.insert(meetingSegment).values(
      parts.map(([startMs, endMs, text, speaker], seq) => ({ meetingId: id, kind: "final" as const, seq, startMs, endMs, text, speaker })),
    );
  }
}

export const finals = async (db: DB, id: string) =>
  db.select().from(meetingSegment).where(and(eq(meetingSegment.meetingId, id), eq(meetingSegment.kind, "final"))).orderBy(asc(meetingSegment.seq));

export const reportOf = async (db: DB, id: string) => (await db.select().from(meetingReport).where(eq(meetingReport.meetingId, id)))[0];

/** Answers with `answer(req, n)`, schema-checked, and reports usage. */
export function scripted(answer: (req: AiRequest<unknown>, n: number) => unknown) {
  const calls: AiRequest<unknown>[] = [];
  const client: AiClient = {
    async generate<T>(req: AiRequest<T>): Promise<T> {
      calls.push(req as AiRequest<unknown>);
      req.onUsage?.({ model: req.model, inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 });
      return req.schema.parse(answer(req as AiRequest<unknown>, calls.length));
    },
  };
  return { client, calls };
}

/** An AiClient that answers `answer(req)` (schema-checked) once `release()` is called. */
export function blocking(answer: (req: AiRequest<unknown>) => unknown) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let entered!: () => void;
  const started = new Promise<void>((r) => (entered = r));
  const calls: AiRequest<unknown>[] = [];
  const client: AiClient = {
    async generate<T>(req: AiRequest<T>): Promise<T> {
      calls.push(req as AiRequest<unknown>);
      entered();
      await gate;
      req.onUsage?.({ model: req.model, inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 });
      return req.schema.parse(answer(req as AiRequest<unknown>));
    },
  };
  return { client, calls, release, started };
}
