import { createHmac, timingSafeEqual } from "node:crypto";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { AppError } from "@/server/errors";
import { getMeetingAccess, meetingSettings, type Meeting } from "./service";
import { storedSeqs } from "./files";

/** Meeting error while audio assembly is being retried; a `failed` meeting with it still takes late chunks. */
export const ASSEMBLY_RETRY_ERROR = "녹음 파일을 합치지 못했어요 — 다시 시도하는 중";

/** Live meetings take audio unless uploading or failed in the processing pipeline. */
export function acceptsAudio(m: Pick<Meeting, "source" | "status" | "error">): boolean {
  if (m.source !== "live" || m.status === "uploading") return false;
  return m.status !== "failed" || m.error === ASSEMBLY_RETRY_ERROR;
}

/** POST /api/meetings/[id]/audio-token: manage access, a meeting that takes audio; token + limits for the recorder. */
export async function issueAudioToken(db: DB, secret: string, u: SessionUser, meetingId: string, now = Date.now()) {
  const { meeting: m, access } = await getMeetingAccess(db, u, meetingId);
  if (access !== "manage") throw new AppError("FORBIDDEN", "녹음할 권한이 없습니다");
  if (!acceptsAudio(m)) throw new AppError("VALIDATION", "녹음할 수 없는 회의입니다");
  const { warnSec } = await liveLimits(db);
  const seqs = await storedSeqs(m.id);
  return {
    /** The recorder numbers its next chunk from here (never restarts at 0 on a meeting with audio). */
    nextSeq: seqs.length ? seqs[seqs.length - 1] + 1 : 0,
    token: signMeetingToken(secret, { meetingId: m.id, userId: u.id }, now),
    limitSec: m.limitSec,
    warnSec,
    startedAt: m.startedAt ? m.startedAt.toISOString() : null,
  };
}

/** Meeting audio tokens live 5 minutes; access is re-checked on every socket connect anyway. */
export const MEETING_TOKEN_TTL_MS = 5 * 60_000;
const PURPOSE = "mindmap-meeting-audio-v1";

/** Recording limits in seconds. */
export type LiveLimits = { limitSec: number; warnSec: number; extendSec: number; hardCapSec: number; lostDeviceSec: number };

/** A recording with no audio socket for this long is finished with the chunks it has. */
export const LOST_DEVICE_SEC = 30 * 60;

/** Admin `meeting.*` minutes → seconds. `limitSec` is the default for new meetings (each meeting keeps its own). */
export async function liveLimits(db: DB): Promise<LiveLimits> {
  const s = await meetingSettings(db);
  return {
    limitSec: s.maxMinutes * 60,
    warnSec: s.warnBeforeMinutes * 60,
    extendSec: s.extendMinutes * 60,
    hardCapSec: s.hardCapMinutes * 60,
    lostDeviceSec: LOST_DEVICE_SEC,
  };
}

const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64url");

function requireSecret(secret: string | undefined): string {
  if (!secret || secret.length < 16) throw new Error("meeting token secret is not configured");
  return secret;
}

const mac = (secret: string, body: string) => createHmac("sha256", requireSecret(secret)).update(`${PURPOSE}.${body}`).digest();

/** `<base64url(payload)>.<base64url(hmac)>`, payload `{ m: meetingId, u: userId, exp }`. */
export function signMeetingToken(secret: string, p: { meetingId: string; userId: string }, now = Date.now()): string {
  const body = b64(JSON.stringify({ m: p.meetingId, u: p.userId, exp: now + MEETING_TOKEN_TTL_MS }));
  return `${body}.${b64(mac(secret, body))}`;
}

export function verifyMeetingToken(
  secret: string,
  token: string,
  now = Date.now(),
): { meetingId: string; userId: string } | null {
  if (typeof token !== "string" || token.length > 1024) return null;
  const [body, sig, ...rest] = token.split(".");
  if (!body || !sig || rest.length) return null;
  const expected = mac(secret, body);
  const given = Buffer.from(sig, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { m?: unknown; u?: unknown; exp?: unknown };
    if (typeof p.m !== "string" || !p.m || typeof p.u !== "string" || !p.u) return null;
    if (typeof p.exp !== "number" || p.exp <= now) return null;
    return { meetingId: p.m, userId: p.u };
  } catch {
    return null;
  }
}
