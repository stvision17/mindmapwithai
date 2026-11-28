# Phase 2A — 회의록 모드 (Meeting Minutes Core) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship 모드 1 (회의록 모드): record a meeting in the browser (or upload a recording), see a live transcript, get AI interim and final reports with 🔴/🔵 review, re-transcribe and split speakers after the meeting, name the speakers, and export the report as Word/PPT/Markdown/한글.

**Architecture:**
- A local Python STT service (`stt/`, faster-whisper `large-v3-turbo` + SpeechBrain ECAPA) runs beside the Node server on `127.0.0.1:9095`. It loads the model on demand and unloads it after 10 idle minutes.
- The browser captures 16 kHz mono PCM16 through an AudioWorklet in 1-second numbered chunks. It keeps each chunk in IndexedDB until the server acks it, and streams chunks over a new WebSocket path `/meeting-audio`.
- The Node server stores the chunks, relays the PCM to the STT service for live text, and pushes transcript and report updates to viewers over SSE.
- When a meeting ends (or an upload finishes), a DB-backed queue re-transcribes the whole recording and splits speakers on the GPU. Claude then writes the final report.

**Tech Stack:** Next.js 16 custom server, Drizzle/Postgres, `ws`, Anthropic SDK (existing `AiClient`), Python 3.12, faster-whisper 1.2.1, ctranslate2 4.9.1, torch 2.11.0+cu128, speechbrain 1.1.2, scikit-learn, FastAPI + uvicorn, ffmpeg.

**Spec:** `docs/spec.md` §7.1, §7.3–§7.7, §7.9, §7.10 (this plan). §7.2 모드 2 + 재생 → Plan 2B. §7.8 압축·삭제 예정 페이지 and §3.4 임시 보기 링크 → Plan 2C.

## Global Constraints

- Korean UI copy. Errors go through `AppError` + `errorResponse`. Every new error code is added to `AppErrorCode` and to `STATUS` in `src/server/api.ts`.
- Live STT model `large-v3-turbo`, `compute_type="float16"`, `language="ko"`. Live decode: `beam_size=1, vad_filter=True, condition_on_previous_text=False`, update every 1.0 s, commit window 15 s (the algorithm in `E:\webServer\StvisionSTT\live_mic.py`).
- Final pass: same model by default (setting `meeting.sttModel`, allowed `large-v3-turbo` | `large-v3`), `beam_size=5, vad_filter=True, condition_on_previous_text=False`.
- Speaker split:
  - ECAPA `speechbrain/spkrec-ecapa-voxceleb` embeds segments ≥ 1.0 s. Cosine affinity is clipped to [0,1], and `SpectralClustering(affinity="precomputed", random_state=0)` clusters it.
  - **N is estimated, and the attendee count is only an upper bound** (listed attendees may not speak):
    - N = 1 when the mean pairwise cosine is ≥ `SINGLE_SPEAKER_COS`. Calibrate this in Task 1: a single-voice file must give 1, and the 3-person meeting must not.
    - Otherwise N = the eigengap of the normalized Laplacian over k in 2..min(6, attendees or 6). On the 3-person test meeting (2026-11-28) the eigengap gave 3.
  - Segments < 1.0 s take the speaker of the nearest embedded neighbour (`E:\webServer\StvisionSTT\meeting_diarize.py`).
- Hallucination filter. Collapse repeats; never delete real speech. The real meeting has "빨간색 ×4" and "오토 ×5", both confirmed by CLOVA.
  - Collapse any run of ≥ 6 identical characters to 3.
  - Collapse a 1–3-word group repeated ≥ 8 times in a row to 2.
  - Drop a segment only when the collapsed text is a single repeated syllable ("하하하"), or when it is identical to the previous segment and longer than 8 characters.
- Meeting limits (admin settings, defaults): `meeting.maxMinutes` 60, `meeting.extendMinutes` 10, `meeting.warnBeforeMinutes` 5, `meeting.hardCapMinutes` 180, `meeting.maxConcurrent` 3, `meeting.monthlyMinutesPerUser` 600, `meeting.interimMinutes` 5, `meeting.uploadMaxMinutes` 180, `meeting.uploadMaxBytes` 1 GB.
- Time over the limit: stop recording only. The transcript and reports are kept (§7.6).
- Who can do what (§7.4):
  - Start a meeting or upload: project owner or editor, or admin (`canCreateMapInProject`).
  - View: any project member, or admin.
  - Attendees: project members, plus free-typed names.
- STT unavailable (§7.7):
  - Recording continues and is saved.
  - The page shows "실시간 받아쓰기 불가 — 녹음은 계속 저장됩니다".
  - Once STT is back, a 「받아쓰기 요청」 button queues the full pass.
  - Never call an external STT service.
- Upload (§7.10): formats mp3, m4a, wav, webm, ogg, flac, mp4, mov. Chunk size 5 MB (5 × 1024 × 1024). Server-side ffmpeg converts to 16 kHz mono wav. Queue status copy:
  - "대기 중"
  - "대기 중 — 음성 인식 PC가 꺼져 있어요"
  - "받아쓰는 중 n%"
  - "화자 나누는 중"
  - "보고서 작성 중"
  - "완료"
  - "실패"
- AI calls go through the existing quota, credit-exhausted and logging rules (§6.1). Models:
  - `meeting_interim` = `claude-haiku-5-5`
  - `meeting_final` = `claude-sonnet-5-5`
  - Both can be changed via `ai.model.<feature>`.
- ffmpeg path from env `FFMPEG_PATH` (default `ffmpeg`; prod `.env.prod` sets `C:\Users\STvision\.vscode\ffmpeg\bin\ffmpeg.exe`); ffprobe = same dir.
- Files live under `MEETING_DIR` (default `runtime/meetings`), one folder per meeting id. Nothing under `public/`.
- Tests never touch the GPU or the network:
  - Node uses `STT_FAKE=1` (fake STT client) and `AI_FAKE=1`.
  - Python unit tests mock the model, except one `@pytest.mark.gpu` smoke test.

## Review Focus

1. **The network drops mid-meeting, and the tab is reloaded before reconnecting.**
   - Expected: chunks queued in IndexedDB are resent after reconnect or reload.
   - The final recording has no gap and no duplicate second.
   - Test: Task 4 queue test `resends unacked chunks in order after reload`, plus Task 3 `duplicate seq is acked but stored once`.
2. **The STT service is down when a meeting starts, and comes up later.**
   - Expected: recording works and the status shows 실시간 받아쓰기 불가.
   - 「받아쓰기 요청」 produces the final transcript.
   - Test: Task 3 `records with STT down and reports sttAvailable=false`, plus Task 6 `queued job waits while STT is down and runs when it returns`.
3. **The meeting hits 60 minutes with nobody pressing 연장.**
   - Expected: a warning at 55:00, and recording stops at 60:00.
   - The meeting moves to the queue, and the transcript so far is kept.
   - Test: Task 3 `stops at the limit and queues the final pass`.
4. **An upload is not audio, or is 3 h 10 m long.**
   - Expected: rejected with a clear Korean message, before any GPU work.
   - Test: Task 5 `rejects non-audio` and `rejects over-length`.
5. **The viewer is not a project member, and guesses a meeting id.**
   - Expected: 404 on GET, on the events stream, on export, and on the audio socket.
   - Test: Task 2 `non-member gets NOT_FOUND`, plus Task 3 `socket rejects token for another meeting`.

---

## File Structure

```
stt/                                  Python STT service (new)
  requirements.txt                    pinned deps (torch from cu128 index)
  start-stt.cmd                       creates/uses stt\.venv, runs uvicorn on 127.0.0.1:9095
  stt_service/__init__.py
  stt_service/gpu.py                  CUDA DLL dirs, lazy model holder, idle unload, one GPU lock
  stt_service/text_filter.py          hallucination filter
  stt_service/live.py                 LiveSession (rolling-window streaming)
  stt_service/batch.py                full pass: transcribe + diarize, progress callback
  stt_service/diarize.py              ECAPA + spectral clustering, speaker count estimate
  stt_service/app.py                  FastAPI: /health, /live (WS), /jobs (POST, GET)
  tests/test_text_filter.py, test_diarize.py, test_live.py, test_app.py, test_gpu_smoke.py
src/server/db/schema.ts               + meeting, meeting_attendee, meeting_segment, meeting_report
drizzle/0003_meetings.sql             generated
src/server/meetings/
  service.ts                          CRUD, access, status transitions, limits
  files.ts                            meeting dir, chunk store, assemble, ffmpeg/ffprobe helpers
  stt-client.ts                       SttClient interface + HTTP/WS impl + fake
  audio-socket.ts                     /meeting-audio WebSocket handler
  events.ts                           in-process pub/sub for SSE
  queue.ts                            DB-backed final-pass worker
  ai.ts                               interim/final report generation
  report-export.ts                    report → TreeNode → existing exporters
src/app/api/meetings/...              routes (Task 2, 3, 5, 6, 7, 9)
src/lib/meetings/recorder.ts          AudioWorklet capture + chunker (browser)
src/lib/meetings/chunk-queue.ts       IndexedDB queue (browser, pure logic testable)
public/worklets/pcm16-worklet.js      AudioWorkletProcessor (downsample to 16 kHz PCM16)
src/app/(app)/meetings/...            pages (Task 8)
src/components/meetings/...           UI components (Task 8)
```

---

### Task 1: STT service (Python)

**Files:**
- Create: all of `stt/` above. Copy `E:\webServer\StvisionSTT\sample_ko.wav` to `stt/tests/fixtures/sample_ko.wav` (16 kHz mono, 30 s TTS).
- Modify: `.gitignore` (+ `stt/.venv/`, `stt/models/`, `stt/**/__pycache__/`).

**Interfaces (HTTP on 127.0.0.1:9095, JSON):**
- Produces:
  - `GET /health` → `{ ok: true, gpu: bool, modelLoaded: bool, liveSessions: int, jobRunning: bool }`.
  - `POST /warm` → loads turbo in the background and returns `{ ok: true }` at once (§7.9 "참석자 지정 화면이 열리면 미리 적재"). Node calls it from `POST /api/meetings/warm` (manage users only), which the new-meeting page fires on open.
  - `WS /live?hotwords=<urlencoded, comma-separated>`. Client sends binary PCM16LE 16 kHz mono frames of any size. The server sends JSON text messages:
    - `{ type: "partial", text: string, startMs: int }`: the live tail, replaced on each update.
    - `{ type: "final", segments: [{ startMs, endMs, text }] }`: committed, monotonically increasing. Times are relative to the session's first sample.
    - The client sends text `"end"`. The server flushes the tail as a last `final` and closes.
  - `POST /jobs` `{ audioPath: string (16 kHz mono wav), maxSpeakers: int|null, hotwords: string[], model: "large-v3-turbo"|"large-v3" }` → `{ jobId }`.
  - `GET /jobs/{id}` → `{ state: "queued"|"transcribing"|"diarizing"|"done"|"failed", progress: 0..100, error?: string, segments?: [{ startMs, endMs, text, speaker: int|null }], speakers?: int }`.
  - Jobs run one at a time. Results stay in memory for 1 h after `done`.
- GPU rules (live has priority; the target is text within 5 s of speech):
  - Use one `PriorityGpuLock`. Live decodes go ahead of any waiting batch work.
  - Batch jobs never hold the GPU for a whole file. Split the audio at VAD silences into windows of ≤ 60 s (`faster_whisper.vad.get_speech_timestamps`), and take the lock once per window. A live update waits for at most one batch window (about 2 s with turbo).
  - Each live session decodes only its latest buffer. If a decode for that session is still running, the new audio is merged into the next decode, never queued as separate work.
  - Turbo is always the live model. A job that asks for `large-v3` loads it **beside** turbo, which needs about 2.2 + about 4 GB on 12 GB, so there is no swap. Unload `large-v3` 600 s after its last job, and turbo after 600 s with no live session and no job.
  - ECAPA runs under the same lock, also per window.

- [ ] **Step 1: Write the failing tests**

```python
# tests/test_text_filter.py
from stt_service.text_filter import clean_segments
def seg(t): return {"startMs":0,"endMs":900,"text":t}
def test_drops_laughter_only_line():
    assert clean_segments([seg("하하하하하하하하하하하하하하")]) == []
def test_keeps_real_repeats_from_meeting():   # both confirmed by CLOVA, 2026-11-28 meeting
    a = seg("날려주고 그 다음에 얘도 빨간색 빨간색 빨간색 빨간색 빨간색")
    b = seg("알았어 알았어 오토 오토 오토 오토 오토보다도 기능이랑은 연동은 아닌데")
    assert clean_segments([a, b]) == [a, b]
def test_collapses_long_loop_but_keeps_rest():
    out = clean_segments([seg("체크 잇 " * 10 + "고")])
    assert out[0]["text"] == "체크 잇 체크 잇 고"
def test_drops_long_consecutive_duplicate():
    a = {"startMs":0,"endMs":900,"text":"바로 멈추는 기능은 없네"}
    b = {"startMs":1000,"endMs":1900,"text":"바로 멈추는 기능은 없네"}
    assert clean_segments([a, b]) == [a]

# tests/test_diarize.py  (synthetic embeddings, no model)
from stt_service.diarize import cluster, estimate_speakers, fill_short
def test_two_clear_groups():  # 10 vectors near e1, 8 near e2 → two labels, groups intact
def test_estimate_speakers_three_groups():  # 3 separated groups → 3
def test_estimate_single_speaker():         # one tight group → 1, even with max_speakers=4
def test_attendee_count_is_upper_bound():   # 3 groups, max_speakers=2 → 2

@pytest.mark.local  # runs only if E:\webServer\StvisionSTT\meeting\audio16k.npy exists (real meeting, never committed)
def test_real_meeting_estimates_three():

# tests/test_gpu_share.py
def test_live_update_waits_at_most_one_batch_window():  # fake model with sleeps: live waits ≤ window time while a job runs
def test_live_decodes_coalesce():                        # 5 frames while busy → 1 extra decode, not 5
def test_large_v3_job_keeps_turbo_loaded():
def test_short_segment_takes_nearest_neighbour_speaker():
    segs = [{"startMs":0,"endMs":3000,"speaker":0},{"startMs":3100,"endMs":3500,"speaker":None},{"startMs":9000,"endMs":12000,"speaker":1}]
    assert [s["speaker"] for s in fill_short(segs)] == [0, 0, 1]

# tests/test_live.py  (fake transcriber returning scripted segments)
def test_partial_then_commit_after_window():  # >15 s buffer with 2 segments → one final, tail stays partial
def test_end_flushes_tail_as_final():

# tests/test_app.py  (FastAPI TestClient, model mocked)
def test_health_reports_unloaded_model():
def test_job_lifecycle_done_with_speakers():
def test_job_failed_on_missing_file():  # state "failed", error mentions path

# tests/test_gpu_smoke.py
@pytest.mark.gpu
def test_sample_ko_transcribes():  # real turbo on fixtures/sample_ko.wav: CER vs known script < 10%
@pytest.mark.gpu
def test_three_live_sessions_latency():  # 3 sessions fed sample_ko.wav in real time; record p90 update latency
```

Record the three-session p90 in the task report. If it is above 2.0 s, set the default `meeting.maxConcurrent` to 2 in Task 2, and say so in the report.

- [ ] **Step 2: Run them and see them fail**

Run: `stt\.venv\Scripts\python -m pytest stt/tests -m "not gpu" -q`
Expected: import errors.

- [ ] **Step 3: Implement the modules in the file list above**

- Port the loops from `E:\webServer\StvisionSTT\live_mic.py` (live) and `meeting_diarize.py` (clustering).
- Eigengap: take the eigenvalues of the normalized Laplacian of the affinity, and choose N in 2..6 at the largest gap.
- `requirements.txt` pins:
  - faster-whisper==1.2.1
  - ctranslate2==4.9.1
  - nvidia-cublas-cu12
  - nvidia-cudnn-cu12
  - torch==2.11.0 (`--extra-index-url https://download.pytorch.org/whl/cu128`)
  - torchaudio==2.11.0
  - speechbrain==1.1.2
  - scikit-learn
  - fastapi
  - uvicorn[standard]
  - pytest
  - httpx
- Decode files with ffmpeg; never use `torchaudio.load`, which needs torchcodec.
- `start-stt.cmd` creates the venv if it is missing, then runs `uvicorn stt_service.app:app --host 127.0.0.1 --port 9095`.

- [ ] **Step 4: Run the tests**

Run: `stt\.venv\Scripts\python -m pytest stt/tests -q`
Expected: all pass. The gpu test passes on this PC.

- [ ] **Step 5: Commit**: `feat(stt): local speech service — live streaming, full pass, speaker split`

---

### Task 2: Meetings data, service and CRUD API

**Files:**
- Modify: `src/server/db/schema.ts`, `src/server/errors.ts`, `src/server/api.ts` (`MEETING_LIMIT` 429, `STT_UNAVAILABLE` 503, `TOO_LARGE` already exists).
- Create:
  - `drizzle/0003_meetings.sql`, made with `npm run db:generate` (rename to `0003_meetings`).
  - `src/server/meetings/service.ts`
  - `src/app/api/meetings/route.ts` (GET list `?projectId=`, POST create)
  - `src/app/api/meetings/[id]/route.ts` (GET, PATCH title/attendees, DELETE soft)
  - `src/app/api/meetings/[id]/speakers/route.ts` (PUT speaker → attendee mapping)
- Test: `tests/services/meetings.test.ts`

**Schema (snake_case tables, `id()` helper):**
- `meeting`:
  - id, projectId → project (cascade), createdBy → user (set null)
  - title text, mode int (1 | 2; only 1 in 2A), source text ('live' | 'upload')
  - status text ('ready' | 'recording' | 'uploading' | 'queued' | 'transcribing' | 'diarizing' | 'reporting' | 'done' | 'failed'), progress int 0, error text null
  - limitSec int, startedAt ts null, endedAt ts null, durationMs int 0
  - sttLiveAvailable boolean true, hasGaps boolean false, lastSeq int null (used by Task 3)
  - createdAt, updatedAt, deletedAt
  - index (projectId, createdAt)
- `meeting_attendee`: id, meetingId (cascade), userId null → user (set null), name text, speaker int null.
- `meeting_segment`:
  - id, meetingId (cascade), kind text ('live' | 'final'), seq int, startMs int, endMs int, text text, speaker int null
  - index (meetingId, kind, seq)
- `meeting_report`:
  - meetingId pk (cascade)
  - interim jsonb null, final jsonb null (both `MeetingReport`)
  - review jsonb `ReviewItem[]` default []
  - updatedAt

**Interfaces:**
- Produces (service.ts):
```ts
export type MeetingStatus = "ready"|"recording"|"uploading"|"queued"|"transcribing"|"diarizing"|"reporting"|"done"|"failed";
export type MeetingAccess = "manage" | "view";   // manage = owner/editor/admin
export function getMeetingAccess(db: DB, user: SessionUser, meetingId: string): Promise<{ meeting: Meeting; access: MeetingAccess }>; // throws NOT_FOUND for non-members and deleted
export function createMeeting(db: DB, user: SessionUser, i: { projectId: string; title: string; source: "live"|"upload"; attendees: { userId?: string; name: string }[] }): Promise<Meeting>; // FORBIDDEN unless owner/editor/admin; limitSec = maxMinutes*60
export function listMeetings(db: DB, user: SessionUser, projectId: string): Promise<MeetingListItem[]>;
export function setStatus(db: DB, id: string, s: MeetingStatus, patch?: { progress?: number; error?: string|null }): Promise<void>;
export function setSpeakerNames(db: DB, user: SessionUser, meetingId: string, map: { speaker: number; attendeeId: string }[]): Promise<void>;
export function meetingSettings(db: DB): Promise<MeetingSettings>; // all meeting.* keys with Global Constraints defaults
export function monthlyMinutesUsed(db: DB, userId: string, now: Date): Promise<number>; // sum durationMs of meetings created by user this month
```

- [ ] **Step 1: Write the failing tests** (`tests/services/meetings.test.ts`, `createTestDb()` + fixtures):
  - `owner and editor can create; viewer gets FORBIDDEN`
  - `non-member gets NOT_FOUND on getMeetingAccess`
  - `new meeting has limitSec 3600 and status ready`
  - `setSpeakerNames rejects attendee from another meeting`
  - `monthlyMinutesUsed sums only this month and this user`
  - `list excludes soft-deleted`
- [ ] **Step 2: Run them; expect a missing-module failure.** `npx vitest run tests/services/meetings.test.ts`
- [ ] **Step 3: Add the schema, generate the migration, implement the service and routes.** Follow the pattern in `src/app/api/comments/route.ts`.
- [ ] **Step 4: Run the tests and `npm run typecheck`. Expect PASS.**
- [ ] **Step 5: Commit**: `feat(meetings): schema, service and CRUD API`

---

### Task 3: Live audio socket, STT relay and events

**Files:**
- Create:
  - `src/server/meetings/stt-client.ts`
  - `src/server/meetings/files.ts`
  - `src/server/meetings/audio-socket.ts`
  - `src/server/meetings/events.ts`
  - `src/app/api/meetings/[id]/audio-token/route.ts` (POST → `{ token }`)
  - `src/app/api/meetings/[id]/events/route.ts` (GET SSE)
  - `src/app/api/meetings/[id]/extend/route.ts` (POST)
- Modify:
  - `server.ts`: add `isMeetingAudio(req)` for pathname `/meeting-audio`. The upgrade wrapper skips it like `/collab`, and routes it to `runtime.meetingAudio.handleUpgrade`.
  - `src/server/runtime.ts` (+ `meetingAudio`, `stt`, `meetingEvents`)
  - `src/server/shutdown.ts`: close sockets, flush chunk files.
- Test: `tests/services/meeting-audio.test.ts` (real `ws` server on an ephemeral port, fake STT, PGlite)

**Interfaces:**
- Produces:
```ts
// stt-client.ts
export interface LiveStt { send(pcm: Buffer): void; end(): Promise<void>; onPartial(cb: (text: string, startMs: number) => void): void; onFinal(cb: (segs: SttSegment[]) => void): void; onClose(cb: (err?: Error) => void): void }
export interface SttClient { health(): Promise<boolean>; openLive(hotwords: string[]): Promise<LiveStt>; startJob(j: SttJobRequest): Promise<string>; getJob(id: string): Promise<SttJobStatus> }
export function createSttClient(baseUrl: string): SttClient;          // STT_URL, default http://127.0.0.1:9095
export function createFakeSttClient(): SttClient;                     // STT_FAKE=1: each 1 s of audio → final "테스트 문장 n"; jobs finish instantly with 2 speakers
// files.ts
export function meetingDir(id: string): string;                        // MEETING_DIR/<id>
export function storeChunk(id: string, seq: number, pcm: Buffer): Promise<boolean>; // false if seq already stored
export function assembleWav(id: string, lastSeq: number): Promise<{ path: string; durationMs: number; missing: number[] }>; // chunks/0..lastSeq.pcm in order → audio.wav (16k mono), missing seqs as 1 s silence
// events.ts
export type MeetingEvent = { type: "partial"; text: string; startMs: number } | { type: "final"; segments: SegmentDto[] } | { type: "status"; status: MeetingStatus; progress: number; sttLive: boolean; remainingSec?: number } | { type: "warn"; remainingSec: number } | { type: "interim"; report: MeetingReport };
export function publish(meetingId: string, e: MeetingEvent): void; export function subscribe(meetingId: string, cb: (e: MeetingEvent) => void): () => void;
```
- Socket protocol (`/meeting-audio?token=…`):
  - Token: HMAC like `signCollabToken`, payload `{ meetingId, userId }`, TTL 5 min. Only `manage` access may get one.
  - Client → server binary frame: 4-byte big-endian `seq` followed by PCM16LE (normally 1 s = 32000 bytes).
  - Server → client JSON: `{ type: "ack", seq }`, `{ type: "limit", remainingSec }`, `{ type: "stop", reason: "limit"|"ended" }`.
  - Client → server text: `"finish"`.
- Behaviour:
  - On the first socket connect: check `maxConcurrent`. A 4th live meeting gets `MEETING_LIMIT`, and the socket is closed with code 4429.
  - Also check `monthlyMinutesPerUser`, then set the status to `recording` and `startedAt`.
  - Every frame: `storeChunk`, then ack. Forward to `LiveStt` only when the seq is new and greater than the last forwarded one, so late resends are stored but not re-transcribed.
  - STT errors or a failed `health()` set `sttLiveAvailable=false` and publish a status event. Recording continues.
  - At `limitSec - warnBeforeMinutes*60`, send `{type:"limit"}` and publish `warn`.
  - At `limitSec`, send `stop: limit`, then finish.
  - `extend` adds `extendMinutes*60` to `limitSec`, up to `hardCapMinutes*60`.
  - **A dropped socket never finishes the meeting.** The meeting stays `recording`, and viewers see "녹음 기기 연결 끊김". The browser keeps recording into IndexedDB and enforces the limit itself (Task 4).
  - The recording finishes in one of three ways:
    - **(a)** The client sends text `"finish:<lastSeq>"`. The client sends this after a limit stop too, once it reconnects.
    - **(b)** The server-side limit is reached while connected. The server sends `stop: limit`, and the client answers with (a).
    - **(c)** No socket for 30 min (lost device). The server finishes with the chunks it has and sets `meeting.hasGaps = true`.
  - On finish:
    1. `end()` the live STT.
    2. `assembleWav(id, lastSeq)`, where a missing seq ≤ lastSeq becomes silence and sets `hasGaps`.
    3. Set `durationMs` and `endedAt`.
    4. Set the status to `queued`, and call the injected `onRecordingFinished(meetingId)`. Task 6 wires this to its queue; until then it is a no-op.
  - **Late chunks:** chunks for a finished meeting are still accepted while their seq is ≤ lastSeq and not already stored. If any were added, re-assemble, clear `hasGaps` when complete, and requeue via `onRecordingFinished`. A meeting with `hasGaps` shows "일부 녹음이 비어 있어요".
  - Add `hasGaps boolean default false` and `lastSeq int null` to `meeting` (Task 2 schema).
  - `createMeetingAudioServer(deps: { db; stt: SttClient; now?: () => Date; onRecordingFinished?: (id: string) => void; limitsOverride?: { limitSec: number; warnSec: number; extendSec: number; hardCapSec: number; lostDeviceSec: number } })`. Tests use `limitsOverride` and a fake clock; production reads `meetingSettings` and converts minutes to seconds.
  - Final live segments are stored as `meeting_segment` kind `live`, with times offset by the `startMs` of the first forwarded chunk.

- [ ] **Step 1: Write the failing tests:**
  - `acks every seq and stores audio`
  - `duplicate seq is acked but stored once`
  - `live finals are saved and published`
  - `records with STT down and reports sttAvailable=false` (fake whose health() is false)
  - `stops at the limit and queues the final pass` (`limitsOverride` limitSec 3, warnSec 1, fake clock)
  - `socket drop does not finish; finish:<lastSeq> after reconnect does`
  - `chunks arriving after finish are added, re-assembled and requeued`
  - `lost device finishes after lostDeviceSec with hasGaps`
  - `extend raises limit but not past hard cap`
  - `fourth concurrent meeting is refused with 4429`
  - `socket rejects token for another meeting`
  - `assembleWav fills a missing seq with silence`
- [ ] **Step 2: Run them; expect a missing-module failure.**
- [ ] **Step 3: Implement.** Hook the SSE route to `subscribe`. Send a `status` event on connect, and a comment heartbeat every 20 s.
- [ ] **Step 4: Run the tests, then `npm run typecheck`. Expect PASS.**
- [ ] **Step 5: Commit**: `feat(meetings): live audio socket with chunk acks, STT relay, limits and events`

---

### Task 4: Browser recorder with offline-safe chunk queue

**Files:**
- Create:
  - `public/worklets/pcm16-worklet.js`
  - `src/lib/meetings/chunk-queue.ts`
  - `src/lib/meetings/recorder.ts`
  - `src/lib/meetings/useMeetingRecorder.ts` (React hook)
- Test:
  - `tests/unit/chunk-queue.test.ts`: uses `fake-indexeddb` (add as a devDependency).
  - `tests/unit/pcm16.test.ts`: tests the pure downsample function exported from `src/lib/meetings/pcm.ts`, which the worklet copies inline.

**Interfaces:**
- Produces:
```ts
// pcm.ts
export function downsampleToPcm16(input: Float32Array, inRate: number): Int16Array; // linear interpolation to 16000 Hz, clamp
// chunk-queue.ts  (IndexedDB "meeting-chunks", store keyed [meetingId, seq])
export function openChunkQueue(): Promise<ChunkQueue>;
export interface ChunkQueue { put(meetingId: string, seq: number, pcm: ArrayBuffer): Promise<void>; ack(meetingId: string, seq: number): Promise<void>; pending(meetingId: string): Promise<{ seq: number; pcm: ArrayBuffer }[]>; // ascending
  meetingsWithPending(): Promise<string[]>; clear(meetingId: string): Promise<void> }
// useMeetingRecorder.ts
export function useMeetingRecorder(meetingId: string): { state: "idle"|"recording"|"reconnecting"|"finishing"|"stopped"; elapsedSec: number; pendingChunks: number; start(): Promise<void>; finish(): Promise<void>; error: string|null };
```
- Behaviour:
  - Start: `getUserMedia({audio:{channelCount:1, echoCancellation:true, noiseSuppression:true}})` → AudioWorklet → 1 s PCM16 chunks.
  - Each chunk: `put` it in the queue, then send it if the socket is open.
  - On reconnect: send `pending()` in order, getting a fresh token from `/audio-token` each time. Backoff is 1 s, 2 s, 4 s, then 8 s max.
  - `ack` deletes the chunk.
  - Hold a Wake Lock while recording, and re-acquire it on `visibilitychange`. Show "화면을 켜두세요".
  - The meetings list page calls `meetingsWithPending()`. If any exist, show the banner "보내지 못한 녹음이 있어요 → 업로드", which opens the meeting page and resends.
  - The token response carries `{ token, limitSec, warnSec, startedAt }`, and `extend` returns the new `limitSec`. The recorder runs its own timer from these, so the limit works while offline: it shows the warning at warnSec and stops capturing at limitSec. When it reconnects, it sends the queued chunks and then `finish:<lastSeq>`.
  - After `finish` and all acks, call `clear`.

- [ ] **Step 1: Write the failing tests:**
  - `downsample 48k→16k keeps length ratio and clamps`
  - `pending returns ascending and excludes acked`
  - `resends unacked chunks in order after reload` (new queue instance, same IndexedDB)
  - `meetingsWithPending lists only meetings with chunks`
  - `recorder stops at limitSec while offline and sends finish after reconnect` (fake socket and clock)
- [ ] **Step 2: Run them; expect them to fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npx vitest run tests/unit/chunk-queue.test.ts tests/unit/pcm16.test.ts`. Expect PASS.**
- [ ] **Step 5: Commit**: `feat(meetings): browser PCM recorder with IndexedDB resend queue and wake lock`

---

### Task 5: Recording file upload

**Files:**
- Create:
  - `src/app/api/meetings/[id]/upload/route.ts`: `PUT ?index=&total=&name=`, with a raw body of at most 5 MB + 64 KB.
  - `src/app/api/meetings/[id]/upload/complete/route.ts`: POST.
  - `src/lib/meetings/uploader.ts`: browser side. Slice the file into 5 MB parts, PUT them in order, resume from `GET …/upload` → `{ received: number[] }`, and report progress.
- Modify: `src/server/meetings/files.ts` (+ `storeUploadPart`, `assembleUpload`, `probeAudio`, `convertToWav`).
- Test: `tests/services/meeting-upload.test.ts`. It uses real ffmpeg, so skip it when `FFMPEG_PATH` is not executable. Fixtures are generated in the test with ffmpeg `sine` and `anullsrc` sources.

**Interfaces:**
- Produces:
```ts
export function probeAudio(path: string): Promise<{ durationMs: number; hasAudio: boolean }>; // ffprobe -show_streams -show_format
export function convertToWav(src: string, dest: string): Promise<void>; // ffmpeg -vn -ac 1 -ar 16000 -sample_fmt s16
```
- Rules:
  - The meeting must have `source='upload'` and `manage` access.
  - Extension in the allowed list. Anything else → `BAD_REQUEST` "지원하지 않는 형식이에요 (mp3, m4a, wav, webm, ogg, flac, mp4, mov)".
  - Cumulative bytes over `uploadMaxBytes` → `TOO_LARGE` "파일이 너무 커요 (최대 1GB)".
  - On complete:
    1. Assemble the parts.
    2. `probeAudio`. No audio stream → `BAD_REQUEST` "음성이 없는 파일이에요".
    3. Duration over `uploadMaxMinutes` → `BAD_REQUEST` "3시간이 넘는 파일은 올릴 수 없어요".
    4. Monthly minutes are exceeded → `MEETING_LIMIT`.
    5. `convertToWav` → `audio.wav`. Set `durationMs`, set the status to `queued`, and call the injected `onRecordingFinished(meetingId)` (the same hook as Task 3; read from `getRuntime().onRecordingFinished`, a no-op until Task 6).
  - Delete the parts after a successful convert.

- [ ] **Step 1: Write the failing tests:**
  - `assembles parts in index order and converts m4a`
  - `resume lists received parts`
  - `rejects non-audio`
  - `rejects over-length` (mock `probeAudio` → 3h10m)
  - `rejects wrong extension`
  - `viewer cannot upload`
- [ ] **Step 2: Run them; expect them to fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests. Expect PASS.**
- [ ] **Step 5: Commit**: `feat(meetings): chunked recording upload with format and length checks`

---

### Task 6: Final-pass queue (re-transcribe + speaker split)

**Files:**
- Create:
  - `src/server/meetings/queue.ts`
  - `src/app/api/meetings/[id]/transcribe/route.ts`: POST, 「받아쓰기 요청」. It accepts meetings in `done`, `failed`, or `queued` with STT down; manage only.
- Modify:
  - `server.ts` / `runtime.ts`: start the worker after `app.prepare()`, and stop it on shutdown.
- Test: `tests/services/meeting-queue.test.ts` (fake STT with a controllable health and job script)

**Interfaces:**
- Produces:
```ts
export function startMeetingQueue(deps: { db: DB; stt: SttClient; now?: () => Date; pollMs?: number; onTranscribed?: (meetingId: string) => Promise<void> }): { kick(): void; stop(): Promise<void> };
// runtime wires getRuntime().onRecordingFinished = queue.kick. onTranscribed defaults to a no-op; Task 7 wires it to generateFinalReport.
```
- Behaviour:
  - Take the oldest `queued` meeting, one at a time.
  - If `stt.health()` is false, keep it `queued` with error "음성 인식 PC가 꺼져 있어요". Retry every 30 s (`pollMs`), and publish status.
  - Otherwise call `startJob`:
    - `audioPath` = `audio.wav`
    - `maxSpeakers` = attendee count when ≥ 1, else null
    - `hotwords` = attendee names
    - `model` from `meeting.sttModel`
  - Poll every 2 s and map the job state to the meeting status (`transcribing` / `diarizing`) with progress, publishing each change.
  - On `done`, replace `meeting_segment` kind `final` in one transaction. Set the status to `reporting`, `await onTranscribed(id)`, then set it to `done`. If `onTranscribed` throws, the meeting is still `done`, with `error` "보고서를 만들지 못했어요"; the transcript is kept.
  - Failure → `failed` with the error.
  - On startup, reset meetings stuck in `transcribing`, `diarizing`, or `reporting` back to `queued`.

- [ ] **Step 1: Write the failing tests:**
  - `runs queued meeting to done with final segments and speakers`
  - `queued job waits while STT is down and runs when it returns`
  - `one job at a time in creation order`
  - `stuck transcribing is requeued on start`
  - `job failure marks meeting failed with message`
  - `transcribe request requeues a done meeting and keeps live segments`
- [ ] **Step 2: Run them; expect them to fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests. Expect PASS.**
- [ ] **Step 5: Commit**: `feat(meetings): GPU queue for full re-transcription and speaker split`

---

### Task 7: Meeting AI — interim and final reports with review

**Files:**
- Create: `src/server/meetings/ai.ts`.
- Modify:
  - `src/server/ai/client.ts` (`AiFeature` += `"meeting_interim" | "meeting_final"`)
  - `src/server/ai/branch.ts` (`DEFAULT_MODELS`, `EFFORT`: interim low, final medium)
  - `src/server/ai/service.ts`: export a feature-agnostic `runAiCall(deps, user, feature, request)` that `runAi` and the meeting code share, covering exhausted state, quota, master CLI fallback, and logging. Do not duplicate that logic.
  - `src/server/ai/fake.ts`: add cases returning deterministic reports.
  - `src/server/meetings/audio-socket.ts`: start the interim timer.
  - `src/server/runtime.ts`: wire the queue's `onTranscribed` to `generateFinalReport`.
- Test: `tests/services/meeting-ai.test.ts`

**Interfaces:**
- Produces:
```ts
export type MeetingReport = { summary: string[]; decisions: string[]; todos: { task: string; owner?: string; due?: string }[] };
export type ReviewItem = { id: string; kind: "flag" | "fix"; segmentId: string; original: string; suggestion?: string; reason: string; state: "open" | "accepted" | "reverted" };
// flag = 🔴 (이상한 점: 잘못 들은 듯한 단어, 앞뒤 모순, 숫자 확인), fix = 🔵 (수정한 문장)
export function generateInterimReport(deps: MeetingAiDeps, meetingId: string): Promise<MeetingReport | null>; // null when < 30 s of new text since last
export function generateFinalReport(deps: MeetingAiDeps, meetingId: string): Promise<void>; // writes final + review
export function applyReview(db: DB, user: SessionUser, meetingId: string, itemId: string, action: "accept" | "revert"): Promise<void>; // accept fix → segment text = suggestion; revert → original
```
- Prompts:
  - The transcript is sent as `[mm:ss 화자n] text` lines, with attendee names substituted when they have been mapped.
  - Over 40,000 characters, the final pass summarizes in 20-minute parts, then merges them.
  - The system prompt says the transcript is from speech recognition and may contain misheard words. Claude must not invent decisions, and every `fix` must quote its original exactly.
  - `review` items whose `original` is not a substring of their segment are dropped.
- Timing:
  - Interim runs every `meeting.interimMinutes` while recording, using the live segments.
  - The AI user is the meeting creator. When quota runs out or credit is exhausted, the interim is skipped and a status note is shown ("AI 사용량이 모두 소진되었습니다"). Recording continues.
- Routes:
  - `src/app/api/meetings/[id]/review/[itemId]/route.ts`: POST `{ action }`.
  - The report is included in GET `/api/meetings/[id]`.

- [ ] **Step 1: Write the failing tests:**
  - `interim report saved and published`
  - `interim skipped when nothing new`
  - `final report writes review; fix with non-matching original is dropped`
  - `accept fix updates segment text; revert restores`
  - `exhausted credit skips interim without stopping`
  - `long transcript is summarized in parts` (fake counts calls)
- [ ] **Step 2: Run them; expect them to fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and the existing `tests/services/ai*.test.ts`. Expect PASS, with no regressions.**
- [ ] **Step 5: Commit**: `feat(meetings): AI interim and final reports with red/blue review`

---

### Task 8: Meeting pages

**Files:**
- Create:
  - `src/app/(app)/meetings/page.tsx`: list by project, the pending-upload banner, and 「새 회의」.
  - `src/app/(app)/meetings/new/page.tsx`: project, title, attendees (members multi-select + free names), and 「녹음 시작」 / 「녹음 파일 올리기」.
  - `src/app/(app)/meetings/[id]/page.tsx`
  - `src/components/meetings/{LiveTranscript,ReportPanel,ReviewList,SpeakerNamer,UploadPanel,StatusBadge,RecordBar}.tsx`
  - `src/app/api/meetings/[id]/audio/route.ts`: `GET ?startMs=&endMs=` returns a wav slice of at most 10 s from `audio.wav`. View access is enough.
  - `src/app/api/meetings/warm/route.ts`: POST. Requires manage access in at least one project, then calls the STT `POST /warm` and ignores failures.
- Modify:
  - `src/components/shell/AppShell.tsx`: the nav item `{ href: "/meetings", label: "회의", Icon: Mic }`.
  - The project page: a "회의" link filtered to that project.
- Test: `tests/e2e/meetings.spec.ts`. Chromium is launched with `--use-fake-ui-for-media-stream --use-fake-device-for-media-stream`, and `.env.e2e` sets `STT_FAKE=1`.

**Page behaviour (`/meetings/[id]`):**
- `ready` + live:
  - A big 「녹음 시작」 button, and the "회의는 60분까지예요" note.
  - While recording, `RecordBar` shows:
    - a red dot and "녹음 중"
    - elapsed / limit
    - 「+10분 연장」, shown from the warn point
    - 「회의 종료」
    - pending-chunk count when it is above 0
  - `LiveTranscript` shows the final lines plus a grey partial line, auto-scrolling unless the user scrolled up.
  - `ReportPanel` shows the interim report.
- Not recording: `StatusBadge` shows the queue copy from Global Constraints. 「받아쓰기 요청」 appears when STT is up and the meeting is `done`/`failed`, or `queued` with STT down.
- `done`:
  - The final transcript with speaker names.
  - `SpeakerNamer`: each 화자n gets a dropdown of attendees and plays a 3-second sample from that speaker's first segment via `GET /api/meetings/[id]/audio?startMs=&endMs=` (manage + view, wav slice).
  - `ReviewList`: 🔴/🔵 items with 수락 / 되돌리기.
  - Export buttons (Task 9).
- Live updates come from `EventSource('/api/meetings/[id]/events')`.

- [ ] **Step 1: Write the failing e2e tests:**
  - `editor records 3 s with fake mic, sees live lines, ends, reaches done with report` (fake STT + fake AI)
  - `viewer sees meeting but no record button`
  - `upload wav shows progress then 완료`
  - `name speakers updates transcript labels`
- [ ] **Step 2: Run `npm run e2e -- meetings.spec.ts`; expect it to fail.**
- [ ] **Step 3: Implement.** Follow the existing shadcn/ui + Tailwind style and the `/schedule` page structure.
- [ ] **Step 4: Run the e2e on the desktop and tablet-landscape projects. Expect PASS.**
- [ ] **Step 5: Commit**: `feat(meetings): meeting list, new meeting, live and result pages`

---

### Task 9: Report export

**Files:**
- Create:
  - `src/server/meetings/report-export.ts`
  - `src/app/api/meetings/[id]/export/route.ts` (`GET ?format=docx|pptx|md|hwpx`)
- Test: `tests/services/meeting-export.test.ts`

**Interfaces:**
- Consumes: `mapToDocx`, `mapToPptx`, `mapToMarkdown`, `mapToHwpx` (all `(title, tree: TreeNode)`) from `src/server/export/`.
- Produces:
```ts
export function reportToTree(m: Meeting, attendees: Attendee[], report: MeetingReport, segments: SegmentDto[]): TreeNode;
// root = title; children in order: "회의 정보" (날짜, 길이, 참석자), "요약", "결정 사항", "할 일" (task — owner, due), "회의록" (one child per speaker turn "[mm:ss] 이름: text")
export function exportMeeting(db: DB, user: SessionUser, meetingId: string, format: ExportFormat): Promise<ExportResult>; // view access; CONFLICT "아직 보고서가 없어요" when final is null
```
- [ ] **Step 1: Write the failing tests:**
  - `tree has the five sections in order`
  - `docx and pptx buffers start with PK and contain the title`
  - `export before report gives CONFLICT`
  - `non-member gets NOT_FOUND`
- [ ] **Step 2: Run them; expect them to fail.**
- [ ] **Step 3: Implement.** Use the filename helper in `src/server/export/filename.ts`.
- [ ] **Step 4: Run the tests. Expect PASS.**
- [ ] **Step 5: Commit**: `feat(meetings): export meeting report to Word, PPT, Markdown and 한글`

---

### Task 10: Admin settings, STT status and deploy wiring

**Files:**
- Modify:
  - `src/app/api/admin/settings/route.ts`: GET/PUT all `meeting.*` keys with integer ranges:
    - maxMinutes 10–180
    - extendMinutes 5–60
    - warnBeforeMinutes 1–15
    - hardCapMinutes 60–600
    - maxConcurrent 1–6
    - monthlyMinutesPerUser 0–100000
    - interimMinutes 1–30
    - uploadMaxMinutes 10–600
    - uploadMaxBytes 10 MB–4 GB
    - sttModel enum
  - `src/app/(app)/admin/settings/` page: a "회의" section.
  - `src/app/api/health/route.ts`: add `stt: boolean`.
  - `.env.example`: `STT_URL`, `STT_FAKE`, `MEETING_DIR`, `FFMPEG_PATH`.
  - `.env.e2e`: `STT_FAKE=1`, `MEETING_DIR=runtime/e2e-meetings`.
  - `docs/runbook.md` (or the existing ops doc):
    - start `stt\start-stt.cmd` in its own terminal ("mindmap stt")
    - order: STT then web
    - ffmpeg path
    - the NAS reverse proxy must allow WebSocket on `/meeting-audio`, the same as `/collab`
- Test: extend `tests/services/settings*.test.ts`: `meeting settings round-trip and reject out-of-range`.

- [ ] **Step 1: Write the failing test.**
- [ ] **Step 2: Run it; expect it to fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the full gate: `npm run typecheck && npm run lint && npm test && npm run e2e`, plus `stt\.venv\Scripts\python -m pytest stt/tests -q`. Expect everything green.**
- [ ] **Step 5: Commit**: `feat(meetings): admin meeting limits, STT health and ops runbook`

---

## Later plans (not in 2A)
- **2B — 모드 2 (맵 + 회의 병행):**
  - map words as hotwords, and live keyword correction to map words
  - a reports pane next to the map
  - timestamped Yjs edit log, plus 음성 + 맵 재생
- **2C — 보관과 공유:**
  - compress recordings to Opus after 7 days
  - the 삭제 예정 page for owners and admins
  - 임시 보기 링크 (§3.4) for maps and meetings
- **Not yet decided by the user:** 회의 자료 업로드 (agenda/slides as hotwords and AI context). Not in any plan until confirmed.
