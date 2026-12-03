import { and, asc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { AppError } from "@/server/errors";
import { meeting, meetingAttendee, meetingReport, meetingSegment } from "@/server/db/schema";
import { publish, type MeetingEvent, type SegmentDto } from "./events";
import { copyForJob, removeJobCopy, sweepUploadLeftovers } from "./files";
import {
  AUDIO_MISSING_MESSAGE, JOB_FAILED_MESSAGE, meetingSettings, REPORT_FAILED_MESSAGE, replaceFinalSegments,
  STT_DOWN_MESSAGE, type Meeting, type MeetingStatus,
} from "./service";
import { meetingHotwords } from "./materials";
import { SttHttpError, type SttClient, type SttJobStatus } from "./stt-client";
import { sweepAbandonedUploads } from "./upload";

/**
 * DB-backed final pass (server.ts graph only: Task 7b's onTranscribed edits maps, carry-in d).
 *
 * - One job at a time, oldest `queued` meeting first (creation order).
 * - STT PC off: the meetings stay `queued` with STT_DOWN_MESSAGE; checked again every `pollMs` (and on kick).
 * - The job reads its own copy of audio.wav (`job-<random>.wav`), so a late re-assembly can replace audio.wav.
 * - Job state → meeting status (`transcribing` / `diarizing`) with progress, published on change.
 * - A job 404 (the STT service restarted and lost it) resubmits the same copy; the STT PC going away mid-job
 *   sends the meeting back to `queued`. Only a job that really failed makes the meeting `failed`.
 * - `done`: final segments replaced (speaker map cleared) in one transaction, then `reporting`,
 *   `await onTranscribed`, then `done` (with REPORT_FAILED_MESSAGE if the report failed; the transcript stays).
 * - kick(id) while that meeting's job runs marks a rerun: it runs once more after this job, never twice in
 *   parallel; several kicks make one rerun, and the report is written only after the last run.
 * - Only the fixed Korean texts reach `meeting.error` and status events; raw errors are logged.
 * - Start: meetings left `transcribing` / `diarizing` / `reporting` by an earlier process go back to `queued`
 *   (retried until the DB answers, before any job is taken). An hourly maintenance pass sweeps abandoned
 *   upload parts and the folders of deleted meetings.
 */
export interface MeetingQueueDeps {
  db: DB;
  stt: SttClient;
  now?: () => Date;
  /** STT-down retry and idle re-check interval (default 30 s). */
  pollMs?: number;
  /** Job status poll interval (default 2 s). */
  jobPollMs?: number;
  /**
   * Called after the final segments are stored (Task 7b: final report). Default no-op. A returned `note` (one of the
   * fixed texts in service.ts, e.g. REPORT_LIMIT_MESSAGE) is written as the `done` meeting's error.
   */
  onTranscribed?: (meetingId: string) => Promise<void | { note: string }>;
  /** First retry delay when the DB is not reachable at start (doubles up to 30 s; default 2 s). */
  dbRetryMs?: number;
  /** Maintenance sweep interval (default 1 h). */
  sweepMs?: number;
  /** A job whose state and progress do not change for this long is given up (default 30 min; uses `now`). */
  jobStallMs?: number;
}

export interface MeetingQueue {
  /** Wakes the worker; for the meeting whose job is running, marks one rerun after it. */
  kick(meetingId?: string): void;
  /** Stops polling and timers; a running job is abandoned (its meeting is requeued on the next start). */
  stop(): Promise<void>;
}

const PROCESSING = ["transcribing", "diarizing", "reporting"] as const;
const MAX_RESUBMITS = 3;
const MAX_POLL_ERRORS = 5;
const STOP_WAIT_MS = 3_000;
/** Unexpected errors (not STT answers) in one meeting's job before it is marked failed. */
const MAX_CRASHES = 3;

const isNotFound = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";
const rawText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function startMeetingQueue(deps: MeetingQueueDeps): MeetingQueue {
  const { db, stt } = deps;
  const pollMs = deps.pollMs ?? 30_000;
  const jobPollMs = deps.jobPollMs ?? 2_000;
  const onTranscribed = deps.onTranscribed ?? (async () => {});
  const now = deps.now ?? (() => new Date());
  const jobStallMs = deps.jobStallMs ?? 30 * 60_000;
  let stopped = false;
  let current: string | null = null;
  const rerun = new Set<string>();
  let kicked = false;
  let wake: (() => void) | null = null;
  const sleepers = new Set<() => void>();
  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  const crashes = new Map<string, number>();

  /** Waits `ms`; stop() always ends it early, kick() only when `kickable`. */
  function sleep(ms: number, kickable: boolean): Promise<void> {
    return new Promise<void>((resolve) => {
      if (stopped) return resolve();
      if (kickable && kicked) {
        kicked = false;
        return resolve();
      }
      const done = () => {
        clearTimeout(t);
        sleepers.delete(done);
        if (wake === done) wake = null;
        resolve();
      };
      const t = setTimeout(done, ms);
      sleepers.add(done);
      if (kickable) wake = done;
    });
  }

  function kick(meetingId?: string) {
    if (stopped) return;
    if (meetingId && meetingId === current) rerun.add(meetingId);
    if (wake) wake();
    else kicked = true;
  }

  function pub(m: Pick<Meeting, "id" | "sttLiveAvailable" | "mapId">, status: MeetingStatus, progress: number, error?: string | null) {
    const e: MeetingEvent = { type: "status", status, progress, sttLive: m.sttLiveAvailable, mapId: m.mapId };
    if (error) e.error = error;
    publish(m.id, e);
  }

  /** Retries `fn` with backoff until it succeeds; false only when stopped first. */
  async function untilDone(what: string, fn: () => Promise<void>): Promise<boolean> {
    for (let delay = deps.dbRetryMs ?? 2_000; !stopped; delay = Math.min(delay * 2, 30_000)) {
      try {
        await fn();
        return true;
      } catch (e) {
        console.error(`[meeting-queue] ${what} failed; retry in ${delay / 1000}s`, rawText(e));
        await sleep(delay, false);
      }
    }
    return false;
  }

  async function resetStuck() {
    // Fable S2: a 「자료로 다시 정리」 / 다시 시도 cut off by the restart (its completion marked `running`) is not a
    // re-STT: it ends `done`, its completion the outcome it saved, else `failed` (다시 시도 offered)
    const cut = await db
      .select({ id: meeting.id })
      .from(meeting)
      .innerJoin(meetingReport, eq(meetingReport.meetingId, meeting.id))
      .where(and(eq(meeting.status, "reporting"), isNull(meeting.deletedAt), sql`${meetingReport.completion}->>'state' = 'running'`));
    for (const { id } of cut) {
      const failed = JSON.stringify({ state: "failed", at: new Date().toISOString() });
      const ended = await db.transaction(async (tx) => {
        const [c] = await tx
          .update(meetingReport)
          .set({ completion: sql`coalesce(${meetingReport.completion}->'result', ${failed}::jsonb)` })
          .where(and(eq(meetingReport.meetingId, id), sql`${meetingReport.completion}->>'state' = 'running'`))
          .returning({ completion: meetingReport.completion });
        const [m] = await tx
          .update(meeting)
          .set({ status: "done", progress: 100, error: null })
          .where(and(eq(meeting.id, id), eq(meeting.status, "reporting")))
          .returning();
        return m ? { m, completion: c?.completion ?? null } : null;
      });
      if (!ended) continue;
      console.log(`[meeting-queue] ${id} was being reorganized when the server stopped: done`);
      pub(ended.m, "done", 100);
      if (ended.completion) publish(id, { type: "completion", completion: ended.completion });
    }
    const rows = await db
      .update(meeting)
      .set({ status: "queued", progress: 0 })
      .where(and(inArray(meeting.status, [...PROCESSING]), isNull(meeting.deletedAt)))
      .returning();
    for (const m of rows) {
      console.log(`[meeting-queue] ${m.id} was being processed when the server stopped: requeued`);
      pub(m, "queued", 0, m.error);
    }
  }

  async function maintenance() {
    await sweepAbandonedUploads(db).catch((e) => console.warn("[meeting-queue] upload sweep failed", rawText(e)));
  }

  const oldestQueued = async (): Promise<Meeting | undefined> =>
    (
      await db
        .select()
        .from(meeting)
        .where(and(eq(meeting.status, "queued"), isNull(meeting.deletedAt)))
        .orderBy(asc(meeting.createdAt), asc(meeting.id))
        .limit(1)
    )[0];

  async function showSttDown() {
    const rows = await db
      .update(meeting)
      .set({ error: STT_DOWN_MESSAGE })
      .where(and(
        eq(meeting.status, "queued"),
        isNull(meeting.deletedAt),
        or(isNull(meeting.error), ne(meeting.error, STT_DOWN_MESSAGE)),
      ))
      .returning();
    for (const m of rows) pub(m, "queued", m.progress, STT_DOWN_MESSAGE);
  }

  async function clearSttDown() {
    const rows = await db
      .update(meeting)
      .set({ error: null })
      .where(and(eq(meeting.status, "queued"), eq(meeting.error, STT_DOWN_MESSAGE), isNull(meeting.deletedAt)))
      .returning();
    for (const m of rows) pub(m, "queued", m.progress);
  }

  /**
   * Conditional status write: only while this job owns the meeting (processing, not deleted). The event carries
   * the row's current mapId (the final report may have just created the meeting map).
   */
  async function setOwned(m: Meeting, set: { status: MeetingStatus; progress?: number; error?: string | null }) {
    const r = await db
      .update(meeting)
      .set(set)
      .where(and(eq(meeting.id, m.id), inArray(meeting.status, [...PROCESSING]), isNull(meeting.deletedAt)))
      .returning({ id: meeting.id, mapId: meeting.mapId });
    if (r.length) pub({ ...m, mapId: r[0].mapId }, set.status, set.progress ?? 0, set.error);
    return r.length > 0;
  }

  /**
   * R16b: a re-run of a meeting that already has a final transcript never makes it `failed`: it goes back to
   * `done` (the old transcript and report stay) with the failure as a note in `error`.
   */
  async function fail(m: Meeting, message: string, raw: unknown) {
    console.error(`[meeting-queue] ${m.id} final pass failed:`, rawText(raw));
    const [had] = await db
      .select({ id: meetingSegment.id })
      .from(meetingSegment)
      .where(and(eq(meetingSegment.meetingId, m.id), eq(meetingSegment.kind, "final")))
      .limit(1);
    if (had) await setOwned(m, { status: "done", progress: 100, error: message });
    else await setOwned(m, { status: "failed", progress: 0, error: message });
  }

  async function requeueSttDown(m: Meeting, raw: unknown) {
    console.warn(`[meeting-queue] ${m.id} STT unreachable during the job; back to queued:`, rawText(raw));
    await setOwned(m, { status: "queued", progress: 0, error: STT_DOWN_MESSAGE });
  }

  async function stillOwned(id: string): Promise<boolean> {
    const [r] = await db.select({ status: meeting.status, deletedAt: meeting.deletedAt }).from(meeting).where(eq(meeting.id, id));
    return !!r && !r.deletedAt && (PROCESSING as readonly string[]).includes(r.status);
  }

  async function finishJob(m: Meeting, st: SttJobStatus) {
    if (!(await stillOwned(m.id))) return;
    const segments = (st.segments ?? [])
      .filter((g) => g && typeof g.text === "string" && g.text.trim())
      .map((g) => ({
        startMs: Number(g.startMs) || 0,
        endMs: Number(g.endMs) || 0,
        text: g.text.trim(),
        speaker: Number.isInteger(g.speaker) ? g.speaker : null,
      }));
    await replaceFinalSegments(db, m.id, segments);
    const rows = await db
      .select()
      .from(meetingSegment)
      .where(and(eq(meetingSegment.meetingId, m.id), eq(meetingSegment.kind, "final")))
      .orderBy(asc(meetingSegment.seq));
    const dto: SegmentDto[] = rows.map((r) => ({
      id: r.id, kind: r.kind, seq: r.seq, startMs: r.startMs, endMs: r.endMs, text: r.text, speaker: r.speaker,
    }));
    publish(m.id, { type: "final", segments: dto });
    if (rerun.delete(m.id)) {
      await setOwned(m, { status: "queued", progress: 0, error: null });
      return;
    }
    if (!(await setOwned(m, { status: "reporting", progress: 100, error: null }))) return;
    let error: string | null = null;
    try {
      const r = await onTranscribed(m.id);
      if (r?.note) error = r.note;
    } catch (e) {
      console.error(`[meeting-queue] ${m.id} report failed:`, rawText(e));
      // the creator's `meeting` bundle is off: say so instead of the generic failure (the transcript stays)
      error = e instanceof AppError && e.code === "FEATURE_OFF" ? e.message : REPORT_FAILED_MESSAGE;
    }
    if (rerun.delete(m.id)) {
      await setOwned(m, { status: "queued", progress: 0, error: null });
      return;
    }
    await setOwned(m, { status: "done", progress: 100, error });
  }

  async function runJob(m: Meeting) {
    current = m.id;
    rerun.delete(m.id);
    let jobFile: string | null = null;
    let crashed = false;
    try {
      const claimed = await db
        .update(meeting)
        .set({ status: "transcribing", progress: 0, error: null })
        .where(and(eq(meeting.id, m.id), eq(meeting.status, "queued"), isNull(meeting.deletedAt)))
        .returning({ id: meeting.id });
      if (!claimed.length) return;
      pub(m, "transcribing", 0);

      try {
        jobFile = await copyForJob(m.id);
      } catch (e) {
        return void (await fail(m, isNotFound(e) ? AUDIO_MISSING_MESSAGE : JOB_FAILED_MESSAGE, e));
      }
      const attendees = await db
        .select({ name: meetingAttendee.name })
        .from(meetingAttendee)
        .where(eq(meetingAttendee.meetingId, m.id))
        .orderBy(asc(meetingAttendee.name));
      const hotwords = await meetingHotwords(db, m.id);
      const { sttModel } = await meetingSettings(db);
      const request = {
        audioPath: jobFile,
        // R11: two or more attendees fix the speaker count; otherwise the service estimates it
        maxSpeakers: attendees.length >= 2 ? attendees.length : null,
        hotwords,
        model: sttModel,
      };
      const submit = async (): Promise<string | null> => {
        try {
          return await stt.startJob(request);
        } catch (e) {
          if (!(await stt.health())) await requeueSttDown(m, e);
          else await fail(m, JOB_FAILED_MESSAGE, e);
          return null;
        }
      };

      let jobId = await submit();
      if (!jobId) return;
      let resubmits = 0;
      let errors = 0;
      let shown: { status: MeetingStatus; progress: number } = { status: "transcribing", progress: 0 };
      // job deadline: no change of state or progress for jobStallMs → given up (R16b applies)
      let seen = "";
      let changedAt = now().getTime();
      for (;;) {
        await sleep(jobPollMs, false);
        if (stopped) return; // left as is: the next start requeues it
        if (now().getTime() - changedAt >= jobStallMs) {
          return void (await fail(m, JOB_FAILED_MESSAGE, `job ${jobId} made no progress for ${jobStallMs / 60_000} min`));
        }
        let st: SttJobStatus;
        try {
          if (!(await stillOwned(m.id))) return; // deleted or changed meanwhile: drop the result
          st = await stt.getJob(jobId);
          errors = 0;
        } catch (e) {
          if (e instanceof SttHttpError && e.status === 404) {
            if (++resubmits > MAX_RESUBMITS) return void (await fail(m, JOB_FAILED_MESSAGE, e));
            console.warn(`[meeting-queue] ${m.id} job ${jobId} lost (STT restarted?); resubmitting`);
            jobId = await submit();
            if (!jobId) return;
            seen = "";
            changedAt = now().getTime();
            continue;
          }
          errors += 1;
          if (!(await stt.health())) return void (await requeueSttDown(m, e));
          if (errors >= MAX_POLL_ERRORS) return void (await fail(m, JOB_FAILED_MESSAGE, e));
          continue;
        }
        const sig = `${st.state}:${st.progress}`;
        if (sig !== seen) {
          seen = sig;
          changedAt = now().getTime();
        }
        if (st.state === "failed") return void (await fail(m, JOB_FAILED_MESSAGE, st.error ?? "job failed"));
        if (st.state === "done") return void (await finishJob(m, st));
        const next = {
          status: (st.state === "diarizing" ? "diarizing" : "transcribing") as MeetingStatus,
          progress: Math.max(0, Math.min(99, Math.round(Number(st.progress) || 0))),
        };
        if (next.status !== shown.status || next.progress !== shown.progress) {
          if (!(await setOwned(m, next))) return;
          shown = next;
        }
      }
    } catch (e) {
      crashed = true;
      // unexpected (e.g. the DB went away mid-job): retry the meeting a few times, then give up visibly
      const n = (crashes.get(m.id) ?? 0) + 1;
      crashes.set(m.id, n);
      console.error(`[meeting-queue] ${m.id} job crashed (${n}/${MAX_CRASHES}):`, rawText(e));
      if (n >= MAX_CRASHES) {
        crashes.delete(m.id);
        await setOwned(m, { status: "failed", progress: 0, error: JOB_FAILED_MESSAGE }).catch(() => {});
      } else {
        await setOwned(m, { status: "queued", progress: 0, error: null }).catch(() => {});
      }
      throw e;
    } finally {
      current = null;
      if (!crashed) crashes.delete(m.id);
      if (jobFile) await removeJobCopy(jobFile);
      // I-3: a kick that arrived after the last check (or during a failure) still gets its rerun
      if (rerun.delete(m.id) && !stopped) {
        const r = await db
          .update(meeting)
          .set({ status: "queued", progress: 0, error: null })
          .where(and(eq(meeting.id, m.id), inArray(meeting.status, ["done", "failed"]), isNull(meeting.deletedAt)))
          .returning({ id: meeting.id, mapId: meeting.mapId })
          .catch((e) => (console.error(`[meeting-queue] ${m.id} rerun requeue failed`, rawText(e)), []));
        if (r.length) pub({ ...m, mapId: r[0].mapId }, "queued", 0);
      }
    }
  }

  async function loop() {
    // job copies and temp files of an earlier process; before any job makes a new copy
    await sweepUploadLeftovers().catch((e) => console.warn("[meeting-queue] startup cleanup failed", rawText(e)));
    if (!(await untilDone("startup requeue", resetStuck))) return;
    void maintenance();
    sweepTimer = setInterval(() => void maintenance(), deps.sweepMs ?? 60 * 60_000);
    sweepTimer.unref?.();
    while (!stopped) {
      try {
        const next = await oldestQueued();
        if (!next) {
          await sleep(pollMs, true);
          continue;
        }
        if (!(await stt.health())) {
          await showSttDown();
          await sleep(pollMs, true);
          continue;
        }
        await clearSttDown();
        await runJob(next);
      } catch (e) {
        // a DB hiccup must never end the worker
        console.error("[meeting-queue] tick failed", rawText(e));
        await sleep(Math.min(pollMs, 5_000), true);
      }
    }
  }

  const running = loop().catch((e) => console.error("[meeting-queue] worker stopped", e));

  return {
    kick,
    async stop() {
      if (stopped) return;
      stopped = true;
      if (sweepTimer) clearInterval(sweepTimer);
      for (const w of [...sleepers]) w();
      let t: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([running, new Promise<void>((r) => (t = setTimeout(r, STOP_WAIT_MS)))]);
      clearTimeout(t);
    },
  };
}
