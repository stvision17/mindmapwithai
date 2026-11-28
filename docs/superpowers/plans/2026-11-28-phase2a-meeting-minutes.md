# Phase 2A — 회의록 모드 (Meeting Minutes Core) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship 모드 1 (회의록 모드): record a meeting in the browser (or upload a recording), see a live transcript, get AI interim and final reports with 🔴/🔵 review, re-transcribe and split speakers after the meeting, name the speakers, and export the report as Word/PPT/Markdown/한글.

**Architecture:**
- A local Python STT service (`stt/`, faster-whisper `large-v3-turbo` + SpeechBrain ECAPA) runs beside the Node server on `127.0.0.1:9095`. It loads the model on demand and unloads it after 10 idle minutes.
- The browser captures 16 kHz mono PCM16 through an AudioWorklet in 1-second numbered chunks. It keeps each chunk in IndexedDB until the server acks it, and streams chunks over a new WebSocket path `/meeting-audio`.
- The Node server stores the chunks, relays the PCM to the STT service for live text, and pushes transcript and report updates to viewers over SSE.
- When a meeting ends (or an upload finishes), a DB-backed queue re-transcribes the whole recording and splits speakers on the GPU. Claude then writes the final report.
- Each meeting grows a **meeting mind map** (`회의: (제목)`) in its project. The interim-report call also returns a map delta. The server applies it through `collab.editMap` as the `meeting-ai` system user, inside the `server.ts` module graph, and touches only AI-made branches.

**Tech Stack:** Next.js 16 custom server, Drizzle/Postgres, `ws`, Anthropic SDK (existing `AiClient`), Python 3.12, faster-whisper 1.2.1, ctranslate2 4.9.1, torch 2.11.0+cu128, speechbrain 1.1.2, scikit-learn, FastAPI + uvicorn, ffmpeg.

**Spec:** `docs/spec.md` §7.1, §7.3–§7.7, §7.9, §7.10 (this plan). §7.2 모드 2 + 재생 → Plan 2B. §7.8 압축·삭제 예정 페이지 and §3.4 임시 보기 링크 → Plan 2C. Meeting mind map: `docs/superpowers/specs/2026-11-28-design-map-layouts-themes-design.md` §2.1, §2.7, §2.8, §5 (amended 2026-11-29; it overrides spec §7.1 item 5 for 모드 1).

**Ledger:** `.superpowers/sdd/2026-11-28-phase2a-meeting-minutes/progress.md`. Rulings R1–R14 and "Carry-in from the design-map plan" are binding; each task's Interfaces block names the ones it must honour.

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
- Feature flag: every new route, page, socket, timer and job calls `assertMeetingsEnabled()` (pages: `notFound()` when `!meetingsEnabled()`), or is started only when `meetingsEnabled()`. This holds until launch (carry-in g).
- Migrations: 0003–0005 exist. The next one is **0006** (`drizzle/0006_meeting_map.sql`, Task 7). Any later 2A migration is 0007.
- **Meeting mind map** (design §2.7/§2.8, rules quoted):
  - Creation. "회의를 시작하면 그 프로젝트에 **"회의: (제목)" 맵**이 생기고 회의 화면에 받아쓰기와 나란히 보인다." The map is created in the meeting's project and follows that project's permissions ("회의 맵은 회의의 프로젝트에 속하고 그 프로젝트 권한을 따른다"). Root text and map title are `회의: <title>`, cut to the 200-character map title limit. Root layout is `right` (`NEW_MAP_LAYOUT`). The map is linked through `meeting.mapId`.
  - Refresh. "**5분마다**(중간 보고서와 같은 시점, 같은 호출) AI가 새 받아쓰기를 보고 가지를 더하거나 다듬는다." The map delta comes from the **same AI call** as the interim report (`meeting_interim` model, every `meeting.interimMinutes`). There is no separate call.
  - Red flag. "**내용에 안 맞는 글**(잘못 들은 듯한 단어, 앞뒤 모순, 확인할 숫자)은 가지 배경을 **연한 빨강**으로 칠하고 이유를 가지 메모에 단다. 사람이 그 가지 글을 고치면 빨강이 빠진다."
    - Stored as the node key `flag: { reason: string }`.
    - Rendered as a light-red background. The reason is shown as the first line of the node's note panel ("확인 필요: <reason>") and in the node tooltip. It is not written into the `note` text, so clearing the flag removes the reason too and never edits the note.
    - Cleared server-side by the stamper, see Task 7 (decision c).
  - Protection. "AI의 주기 갱신은 사람이 고친 가지를 지우거나 덮어쓰지 않는다. 새 가지를 붙이거나 AI가 만든 그대로인 가지만 다듬는다." / "기록이 없는 가지(기존 맵, 옮긴 가지 포함)는 사람 것으로 보고 보호한다."
    - The periodic AI may rewrite, delete or flag a node only when its live `editedKind === "ai"`.
    - A node with no stamp counts as human; that includes the server-created root (carry-in i).
    - Before deleting, every descendant must also be `editedKind === "ai"`. Otherwise the delete is dropped.
    - Adding new children under any node (human, unstamped or ai) is allowed.
    - All checks run inside the `editMap` fn against the live doc (carry-in a). `editMap` is not atomic, so the fn validates every op first and writes after. It drops invalid ops one by one and never throws after its first write.
  - Final pass. "회의 종료 → 정밀 받아쓰기·화자 구분 후 한 번 더 정리하고 화자 이름을 반영한다." / "회의가 끝난 뒤 정리할 때도 같은 보호 규칙을 쓴다." The final-report call returns a delta under the same protection rule.
  - "AI가 만든 가지를 사람이 고치면 human으로 바뀌고, 그 뒤로 보호된다." A person pressing W on an AI branch re-stamps the moved nodes human (decision b, Task 7). This progressive freezing is intended.
  - **AI actor = the dedicated system user `meeting-ai`** (`MEETING_AI_USER_ID = "meeting-ai"`, name "회의 AI"). Migration 0006 seeds it with `banned = true`, `status = 'active'` and no `account` row, so it can never sign in. All meeting-map writes use `editMap(mapId, { userId: "meeting-ai", kind: "ai" }, fn)`. Quota and AI logging stay on the meeting creator.
    - Trade-off: a dedicated user exists in every DB, including tests, and keeps meeting edits apart from Claude-CLI/MCP edits in "누가 · 언제". It costs one seeded row, a reserved username, and filtering it out of `listUsers`/`searchUsers`. The `claude` bot was rejected because it exists only after `scripts/create-bot.ts` runs and would merge two different actors.
  - Module graph (carry-in d). Only modules reached from `server.ts` call `editMap`: the audio socket's interim timer, the queue's final pass, and the `onSpeakersNamed` closure. Next routes never import `src/server/meetings/ai.ts` or `src/server/meetings/map-writer.ts`; they reach those only through runtime closures set in `server.ts`, like `onRecordingFinished`.
  - Serialisation (carry-in e). One shared per-map write queue, `getRuntime().mapWrites = createKeyedQueue()`, is created in `server.ts` and passed to both `createMcpHandler` and the meeting AI. MCP and meeting writes to one map then run one after another.
  - Before every `editMap`, check that the map row exists and `deletedAt` is null. If not, skip the map write and keep the report (design-map Task 4 binding).
  - Mode 2 (an existing map + meeting) is out of 2A. The AI never edits a non-meeting map during a meeting.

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
6. **The AI overwrites something a person wrote on the meeting map** (design §5 "Claude가 사용자가 고친 내용을 덮어써서 사라짐").
   - Expected:
     - A human or unstamped node is never rewritten, flagged or deleted by a refresh or the final pass.
     - An ai node with a human descendant is not deleted.
     - A human edit that lands while the AI call is running survives.
   - Test: Task 7 `never rewrites a human node`, `never rewrites an unstamped node`, `never deletes a human node`, `does not delete an ai parent with a human child`, `skips a rewrite when live text differs from seen`, `a human edit made while the AI call runs survives`, `final pass follows the same protection`.
7. **The meeting map churns on every refresh** (design §5 "회의 맵이 AI 갱신 때마다 크게 뒤바뀌어 회의 중 따라가기 어려움").
   - Expected:
     - A refresh never moves or reorders existing nodes.
     - It applies at most 15 adds, 5 rewrites, 2 deletes and 10 flags.
     - An unchanged rewrite writes nothing.
     - No new transcript means no AI call and no write.
   - Test: Task 7 `refresh never moves existing nodes`, `caps ops per refresh and drops the rest`, `identical rewrite writes nothing`, `interim skipped when nothing new` (asserts zero AI calls and an unchanged map state vector).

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
  ai.ts                               interim/final report + map delta generation (server.ts graph only)
  review.ts                           applyReview (imported by Next routes instead of ai.ts)
  map.ts                              ensureMeetingMap, MEETING_AI_USER_ID (DB only, any graph)
  map-delta.ts                        MapDelta schema + pure applyMeetingDelta(doc, …)
  map-writer.ts                       editMap callers: writeMeetingMap, renameSpeakersInMap (server.ts graph only)
  context.ts                          transcript span for AI 정리하기 on a meeting map (DB only)
  report-export.ts                    report → TreeNode → existing exporters
drizzle/0006_meeting_map.sql          meeting-ai user + meeting_report.interim_through_ms (Task 7)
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
  - `tests/unit/recorder.test.ts`: the recorder's socket state machine with a fake socket, fake clock and fake-indexeddb.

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
- **Binding protocol: `.superpowers/sdd/2026-11-28-phase2a-meeting-minutes/task-4-protocol-notes.md`.** It overrides anything above that differs. In short:
  - Start seq at `max(localMaxSeq + 1, nextSeq)`. `nextSeq` comes from the server `hello` message and the token response, which is `{ token, limitSec, warnSec, startedAt, nextSeq }` (R1 + Task 3 Fable round).
  - Delete a chunk only on its own `ack`. Never clear on `stop:"ended"`; ended ≠ queued (ledger Task 3 carry).
  - No reply within about 10 s → resend on the same socket.
  - Chunks are exactly 32,000 bytes.
  - `{type:"drop"}` → keep the chunk, stop retrying it, and show "일부 녹음을 보내지 못했어요" (ledger carry).
  - Finish: flush, wait for acks, then send `finish:<n>`, resending it on every reconnect until `ended`. Late chunks after `ended` → send one more `finish:<n>`, then close.
  - Close codes:
    - 4401 → new token, reconnect.
    - 4403 or 4404 → stop.
    - 4409 REPLACED → terminal, no reconnect.
    - 4409 NOT_RECORDING → stop, keep local chunks, tell the user.
    - 4429 → do not begin capture before the first successful open.
    - 1001/1006/1011 → back off.
  - Limits: `stop:"limit"` → stop, flush, finish. Remaining time comes from the SSE `status.remainingSec`. The local timer is used only while offline.
- The hook is used only on meeting pages, which are flag-gated (Task 8).

- [ ] **Step 1: Write the failing tests:**
  - `downsample 48k→16k keeps length ratio and clamps`
  - `pending returns ascending and excludes acked`
  - `resends unacked chunks in order after reload` (new queue instance, same IndexedDB)
  - `meetingsWithPending lists only meetings with chunks`
  - `recorder stops at limitSec while offline and sends finish after reconnect` (fake socket and clock)
  - `first seq is max(local+1, hello.nextSeq)`: local max 4 and nextSeq 9 → first frame seq 9.
  - `ended does not clear chunks; only acks do`: after `stop:"ended"` with seq 3 unacked, `pending()` still has 3.
  - `drop keeps the chunk and stops retrying it`: no second send of that seq, the chunk stays in the queue, and `error` is set.
  - `4401 fetches a new token and reconnects`; `4409 REPLACED stops without reconnect` (zero further opens).
  - `4429 before the first open never starts capture`: `getUserMedia` is not called.
  - `finish is resent on reconnect until ended`
- [ ] **Step 2: Run them; expect them to fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npx vitest run tests/unit/chunk-queue.test.ts tests/unit/pcm16.test.ts tests/unit/recorder.test.ts`. Expect PASS.**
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
  - Both routes call `assertMeetingsEnabled()` first (carry-in g).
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
  - `server.ts`: start the worker after `app.prepare()`, only when `meetingsEnabled()`, and stop it on shutdown. Set `getRuntime().onRecordingFinished = queue.kick` there. Wire `onTranscribed` as a closure in `server.ts`, not in `runtime.ts`: `runtime.ts` is imported by both module graphs (carry-in d), and Task 7's final pass calls `editMap`.
  - `src/server/meetings/files.ts`: `sendEnded`/`storedSeqs` EBUSY must not skip assembly (ledger Task 3 minor "fix with Task 4 or 6", taken here).
- Test: `tests/services/meeting-queue.test.ts` (fake STT with a controllable health and job script)

**Interfaces:**
- Produces:
```ts
export function startMeetingQueue(deps: { db: DB; stt: SttClient; now?: () => Date; pollMs?: number; onTranscribed?: (meetingId: string) => Promise<void> }): { kick(): void; stop(): Promise<void> };
// server.ts wires getRuntime().onRecordingFinished = queue.kick. onTranscribed defaults to a no-op; Task 7 wires it (in server.ts) to generateFinalReport.
```
- Ledger carries this task must honour:
  - **R11:** `maxSpeakers` = attendee count when there are ≥ 2 attendees, else null. This supersedes the earlier "≥ 1" text.
  - **R13:**
    - `replaceFinalSegments` clears `speakerMap` in the same transaction. This already exists; keep it.
    - A job 404 after an STT restart means resubmit the job; it is not a failure.
    - Never show raw job error strings. Map them to Korean copy ("받아쓰기에 실패했어요"), and log the raw text.
  - **Task 3 carry, requeue dedupe:**
    - `kick` for a meeting that is already `transcribing`/`diarizing`/`reporting` sets a "rerun" mark. The meeting runs once more after the current job, never twice in parallel.
    - Several kicks collapse into one rerun.
  - **Task 3 carry, EPERM:** a job never reads `audio.wav` directly. Before `startJob`, copy it to `job.wav` and pass that path; delete it after `done`/`failed`. Re-assembly can then rename over `audio.wav` while a job runs.
  - **Task 3 carry, restart recovery:**
    - On start, find meetings in `recording` with `endedAt` set, and `failed` meetings carrying `ASSEMBLY_RETRY_ERROR`.
    - Re-assemble them from disk using the **stored** `lastSeq` (not the highest stored chunk), then queue them.
- Behaviour:
  - Take the oldest `queued` meeting, one at a time.
  - If `stt.health()` is false, keep it `queued` with error "음성 인식 PC가 꺼져 있어요". Retry every 30 s (`pollMs`), and publish status.
  - Otherwise call `startJob`:
    - `audioPath` = `job.wav` (a copy of `audio.wav`, see EPERM above)
    - `maxSpeakers` per R11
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
  - `one attendee sends maxSpeakers null; three send 3` (R11)
  - `job 404 after STT restart resubmits`: a second `startJob` call happens and the status is not `failed`.
  - `raw job error is not shown`: `meeting.error` is the Korean copy and does not contain the raw string.
  - `kick while transcribing runs once more after, not twice`: two `startJob` calls in total, never overlapping.
  - `job reads job.wav; re-assembly during a job succeeds` (rename over `audio.wav` while the fake job is open)
  - `restart re-assembles recording-with-endedAt using stored lastSeq`
  - `transcribe route is 404 when meetings are disabled`
- [ ] **Step 2: Run them; expect them to fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests. Expect PASS.**
- [ ] **Step 5: Commit**: `feat(meetings): GPU queue for full re-transcription and speaker split`

---

### Task 7: Meeting AI — interim and final reports, review, and the meeting mind map

**Files:**
- Create:
  - `src/server/meetings/ai.ts`: report and delta generation. Imported only from the `server.ts` graph (audio socket, queue, `server.ts`).
  - `src/server/meetings/review.ts`: `applyReview`. Next routes import this, never `ai.ts`.
  - `src/server/meetings/map.ts`: `MEETING_AI_USER_ID`, `ensureMeetingMap`, `meetingMapRow`. DB only, so any graph may import it.
  - `src/server/meetings/map-delta.ts`: the `MapDelta` zod schema, `DELTA_CAPS`, and the pure `applyMeetingDelta`.
  - `src/server/meetings/map-writer.ts`: `writeMeetingMap` and `renameSpeakersInMap`. These are the only callers of `editMap` for meetings, and they live in the `server.ts` graph only.
  - `src/server/meetings/context.ts`: `meetingContextFor`, the transcript span for AI 정리하기. DB only.
  - `drizzle/0006_meeting_map.sql`:
    - `npm run db:generate` produces the column `meeting_report.interim_through_ms integer not null default 0`; rename the file to `0006_meeting_map`.
    - Then append by hand: `INSERT INTO "user" (id, name, email, email_verified, username, display_username, role, banned, ban_reason, status) VALUES ('meeting-ai', '회의 AI', 'meeting-ai@system.invalid', false, 'meeting-ai', '회의 AI', 'user', true, 'system', 'active') ON CONFLICT DO NOTHING;`.
  - `src/app/api/meetings/[id]/review/[itemId]/route.ts`: POST `{ action }`, with `assertMeetingsEnabled()`.
- Modify:
  - `src/server/db/schema.ts` (`meetingReport.interimThroughMs`)
  - `src/server/ai/client.ts`: `AiFeature` += `"meeting_interim" | "meeting_final"`.
  - `src/server/ai/branch.ts`:
    - `DEFAULT_MODELS` and `EFFORT`: interim low, final medium.
    - `ORGANIZE_MEETING_SYSTEM` and `SPLIT_MEETING_SYSTEM`: fixed system prompts that add the transcript-context rule.
  - `src/server/ai/service.ts`:
    - Export a feature-agnostic `runAiCall(deps, userId, feature, request)`. `runAi` and the meeting code share it for exhausted state, quota, master CLI fallback and logging. Do not duplicate that logic.
    - Organize gets the meeting context (W-from-meeting below), and the organize output gains `targetId?`.
  - `src/server/ai/fake.ts`: deterministic meeting cases (below).
  - `src/lib/mindmap/doc.ts`:
    - `NodeData` += `flag: { reason: string } | null` and `meetingSpan: { startMs: number; endMs: number } | null`.
    - Validate both when reading, as is done for `layout`.
    - `updateNode` does not write either key; only `map-delta.ts` does.
    - Export `FLAG_KEY = "flag"` and `SPAN_KEY = "meetingSpan"`.
  - `src/server/collab/stamps.ts`: the flag clear (decision c).
  - `src/server/mcp/handler.ts`: `McpHandlerDeps.writeQueue?: KeyedQueue`. Use it when given, else create one, as today.
  - `src/server/runtime.ts`: `mapWrites?: KeyedQueue` and `onSpeakersNamed?: (meetingId: string) => void` (fields only, no wiring).
  - `server.ts`, behind `meetingsEnabled()`:
    - Create `runtime.mapWrites` and pass it to `createMcpHandler`.
    - Wire the queue's `onTranscribed` to `generateFinalReport`.
    - Set `runtime.onSpeakersNamed` to a closure calling `renameSpeakersInMap`.
    - Pass `{ collab, mapWrites }` into the audio socket deps.
  - `src/server/meetings/audio-socket.ts`:
    - On the first `ready → recording` transition, call `ensureMeetingMap`: fire-and-forget, with failures logged.
    - Start the interim timer.
  - `src/app/api/meetings/[id]/speakers/route.ts`: after `setSpeakerNames` succeeds, call `getRuntime().onSpeakersNamed?.(id)`.
  - `src/server/services/accounts.ts`: reserve the username `meeting-ai` beside `claude`. `listUsers` excludes `id = MEETING_AI_USER_ID`.
  - `src/server/services/invites.ts`: `searchUsers` excludes it too.
- Test:
  - `tests/unit/meeting-map-delta.test.ts`: a pure Y.Doc with `installStamper`.
  - `tests/unit/stamps.test.ts`: extend it.
  - `tests/unit/meeting-map-graph.test.ts`: the import-graph guard.
  - `tests/services/meeting-ai.test.ts`: PGlite plus a real collab server from `tests/helpers/collab.ts`.
  - `tests/services/ai.test.ts`: extend it for the meeting context.

**Interfaces:**
- Consumes:
  - `editMap` from `src/server/collab/server.ts`: not atomic; validate inside fn; server graph only.
  - `createKeyedQueue` from `src/server/mcp/handler.ts`.
  - `createMap` from `src/server/services/maps.ts`.
  - `validText`, `MAX_TEXT`, `MAX_NOTE` and `MAX_MAP_NODES` from `src/server/mcp/mapOps.ts`.
  - `assertMeetingsEnabled` / `meetingsEnabled`.
- Ledger carries: design-map carry-in a–i, T1 M2 (accepted below), and the design-map Task 4 binding (map exists before `editMap`).
- Produces:
```ts
// ai.ts
export type MeetingReport = { summary: string[]; decisions: string[]; todos: { task: string; owner?: string; due?: string }[] };
export type ReviewItem = { id: string; kind: "flag" | "fix"; segmentId: string; original: string; suggestion?: string; reason: string; state: "open" | "accepted" | "reverted" };
// flag = 🔴 (이상한 점: 잘못 들은 듯한 단어, 앞뒤 모순, 숫자 확인), fix = 🔵 (수정한 문장)
export type MeetingAiDeps = { db: DB; api: AiClient | null; cli: AiClient | null; collab: CollabHandle | null; mapWrites: KeyedQueue; now?: () => Date };
export function generateInterimReport(deps: MeetingAiDeps, meetingId: string): Promise<{ report: MeetingReport; map: DeltaResult | null } | null>; // null (no AI call) when < 30 s of new text since interimThroughMs
export function generateFinalReport(deps: MeetingAiDeps, meetingId: string): Promise<void>; // ensureMeetingMap, final report + review + final map delta
// review.ts
export function applyReview(db: DB, user: SessionUser, meetingId: string, itemId: string, action: "accept" | "revert"): Promise<void>; // accept fix → segment text = suggestion; revert → original
// map.ts
export const MEETING_AI_USER_ID = "meeting-ai";
export function ensureMeetingMap(db: DB, meetingId: string): Promise<string | null>; // map id, or null when it could not be made
// map-delta.ts
export type MapDelta = {
  add: { ref: string; parent: string; text: string; note?: string; lines: [number, number]; flag?: string }[]; // parent = existing node id or the ref of an earlier add
  rewrite: { id: string; seen: string; text?: string; note?: string; lines?: [number, number] }[];          // seen = the text the AI was shown
  remove: { id: string; seen: string }[];
  flags: { id: string; reason: string | null }[];                                                          // null = clear
};
export const DELTA_CAPS = { live: { add: 15, rewrite: 5, remove: 2, flags: 10 }, final: { add: 60, rewrite: 30, remove: 10, flags: 30 } };
export type DeltaResult = { added: number; rewritten: number; removed: number; flagged: number; dropped: { op: string; id?: string; reason: "unknown-id" | "human" | "human-descendant" | "stale" | "cap" | "invalid" | "map-full" }[] };
export function applyMeetingDelta(doc: Y.Doc, delta: MapDelta, o: { lineSpans: { startMs: number; endMs: number }[]; caps: typeof DELTA_CAPS.live }): DeltaResult;
// map-writer.ts
export function writeMeetingMap(deps: MeetingAiDeps, meetingId: string, delta: MapDelta, o: { lineSpans: { startMs: number; endMs: number }[]; final: boolean }): Promise<DeltaResult | null>; // null = no map / map deleted
export function renameSpeakersInMap(deps: MeetingAiDeps, meetingId: string): Promise<void>;
// context.ts
export function meetingContextFor(db: DB, userId: string, mapId: string, tree: TreeNode, nodeId: string): Promise<{ targetId: string; transcript: string; editedId: string } | null>;
```

**Map creation (`ensureMeetingMap`):**
- If `meeting.mapId` is set and the map row exists, return it.
- Otherwise, if creation is allowed, call `createMap(db, meeting.createdBy, { projectId: meeting.projectId, title: cut("회의: " + title, 200), templateKey: "blank" })`. That gives root text = title and root layout `right`. Then run a conditional `UPDATE meeting SET map_id = … WHERE id = … AND map_id IS NULL`. If no row is updated, another call won the race: soft-delete the new map and return the winner's id.
- Creation is allowed in two cases:
  - **(a)** On the live `ready → recording` transition (audio socket).
  - **(b)** At the start of `generateFinalReport` when `meeting.final` is still null. This is how upload meetings get their map: it is built by the final pass alone.
- A re-run (「받아쓰기 요청」) after the user deleted the meeting map does not recreate it.
- If `createdBy` is null or `createMap` throws FORBIDDEN, return null and log. The meeting continues without a map, and the page shows "회의 맵을 만들지 못했어요".

**Interim / final call (one call carries both report and delta):**
- Prompt. The new transcript lines are numbered `n. [mm:ss 화자n] text`; attendee names are substituted when mapped. Also sent:
  - The current interim report.
  - The map outline. Each line is `[<id>] (ai|사람) text`, indented by depth; every non-ai node shows `(사람)`, the root included.
- The system prompt (fixed, cached) says:
  - The transcript is from speech recognition and may contain misheard words.
  - Do not invent decisions. Every `fix` must quote its original exactly.
  - Add new branches under the best existing branch.
  - Propose rewrites, deletes and flags only for `(ai)` lines; `(사람)` lines are fixed.
  - Never move branches.
  - Use `flag` for misheard words, contradictions and numbers to check, with a short reason.
  - Keep changes small; the map must stay easy to follow during the meeting.
- The schema is `{ report: MeetingReport, delta: MapDelta }` for interim, and `{ report, review, delta }` for final.
- `lines` map to `lineSpans[n-1]` = that line's segment `{ startMs, endMs }`. The applier stores `meetingSpan = { startMs: span(from).startMs, endMs: span(to).endMs }` on each added or rewritten node. Times are ms from meeting start. They are stable across the live and final segments, unlike segment ids: `replaceFinalSegments` re-creates the final rows.
- Length:
  - Interim sends only lines after `interimThroughMs`.
  - Final over 40,000 characters runs in 20-minute parts. Each part call returns `{ partial report, review, delta }` and its delta is applied before the next part, which re-reads the outline. A last merge call returns the report only.
- `review` items whose `original` is not a substring of their segment are dropped.

**Applying the delta (`writeMeetingMap` → `applyMeetingDelta`):**
- `writeMeetingMap`:
  1. Run `meetingMapRow`. If there is no map or `deletedAt` is set, return null.
  2. `deps.mapWrites.run(mapId, () => collab.editMap(mapId, { userId: MEETING_AI_USER_ID, kind: "ai" }, (doc) => { result = applyMeetingDelta(doc, delta, …) }))`.
- `applyMeetingDelta` has two phases inside the one fn:
  - **Plan.** Read the live doc and decide each op. Order: caps first (ops beyond the cap → `cap`), then the checks below.
    - add:
      - The parent exists, or is an earlier `ref`.
      - `validText` passes.
      - Depth below the existing parent is ≤ 3.
      - The node count stays ≤ `MAX_MAP_NODES` (`map-full`).
    - rewrite: the target exists and its live `editedKind === "ai"` (else `human`). Its live text, normalised, equals `seen` (else `stale`).
    - remove: as rewrite, and also every descendant is `editedKind === "ai"` (else `human-descendant`).
    - flag: the target is `editedKind === "ai"`, or is a node added in this delta. The reason is ≤ 200 characters.
  - **Write.** Do only the ops that passed:
    - `addChild` and `updateNode` for adds; set `meetingSpan`.
    - For a rewrite: if the text and note are both unchanged, write nothing.
    - Set or delete `flag`.
    - `deleteSubtree` for removes.
  - It never throws once writing starts. The only write is `editMap`'s transaction; the stamper stamps everything `ai` by `meeting-ai`.
- The delta schema has no move or reorder op. That is the churn guard: existing nodes keep `parentId` and `order`.
- Accepted residual risk (T1 M2): an offline client's stale `aiMark` can stamp a person's offline text edit `ai`. The `seen` guard does not catch that case. It is rare (offline during an AI apply), so accept it.

**Decision c, fixing the text clears the red (server-side, `stamps.ts`):**
- The observer also records which node ids had `flag` written in the transaction. `flag` is not a trigger key, so writing it alone never restamps.
- When stamping a node whose changed keys include `text`, and whose `flag` was not written in the same transaction, delete `flag` (inside the `STAMP_ORIGIN` transaction).
- Effects:
  - A person's text fix clears the red. This is the design rule.
  - A note-only, colour, layout or collapse edit keeps it (carry-in c).
  - A W apply that relabels the node clears it, because the text the reason referred to is gone.
  - A refresh that rewrites the text and re-flags in the same delta keeps the new flag.
- Chosen over a client-side clear because clients are not trusted for stamps (design §2.8), and every writer (web, MCP, AI) goes through the stamper.

**Decision b, W on an AI branch freezes it (intended):**
- `applyOrganize` marks new and relabelled nodes ai (`markAi`). Nodes it only re-groups are moved by the person's own connection, so the stamper stamps them `human`. From then on the refresh never rewrites, flags or deletes them.
- This is intended: the person accepted that structure in the preview, and human curation wins over the periodic AI.
- What follows:
  1. Refreshes still **add** new children under frozen branches.
  2. Nodes that W created or relabelled stay ai and remain refinable.
  3. The outline shows frozen nodes as `(사람)`, so the model spends its budget on additions; the server drops anything else anyway.
  4. 「최근 수정」 shows the curated areas in orange.
  5. There is no "unfreeze" control in 2A.
  6. Over a long meeting the AI mostly appends. This is the expected end state, not a defect.

**W-from-meeting (AI 정리하기 on a meeting-map node):**
- In `execute` for `organize`, call `meetingContextFor`. It returns null (plain organize, unchanged) unless all of these hold:
  - `meetingsEnabled()`.
  - A non-deleted meeting has `mapId = input.mapId`.
  - `getMeetingAccess` gives the user view access. A person invited to the map alone gets no transcript.
- Target:
  - The selected node if it has children or long text.
  - Otherwise its parent, so a single fixed leaf is re-organized with its siblings (design: "주변 가지까지").
  - The output carries `targetId`.
- Span:
  - The union of `meetingSpan` over the target and its descendants, padded ±15 s.
  - With no span on any of them, return null.
  - Segments come from `final` if any, else `live`, overlapping the span. They are rendered as `[mm:ss 이름] text`, capped at 6,000 characters, keeping the lines nearest the selected node's own span.
- Prompt. Use `ORGANIZE_MEETING_SYSTEM` (or `SPLIT_MEETING_SYSTEM` for long text). It marks the selected node "(방금 고친 가지)" and says "사람이 고친 글이 맞다; 받아쓰기는 맥락으로만 쓴다". The rest of organize/split is unchanged: preview → apply on the client, normal stamps (decision b).

**Speaker names:**
- The final pass writes mapped attendee names, else `화자n`.
- When speakers are named after `done`, `onSpeakersNamed` → `renameSpeakersInMap`. It replaces whole-token `화자n` with the mapped name in `text`/`note` of **ai nodes only**, through `editMap` + `mapWrites`, with no AI call. It re-writes an existing `flag` in the same transaction, so a rename does not clear the red.

**Timing:**
- Interim runs every `meeting.interimMinutes` while recording, using the live segments.
  - `MEETING_INTERIM_SEC` overrides it only when `STT_FAKE=1` (e2e: 2 s).
  - A tick is skipped while the previous run for that meeting is still in flight.
  - After a successful call, `interimThroughMs` advances to the last line sent.
- The billing user is the meeting creator. When quota runs out or credit is exhausted, the interim and its delta are skipped, and a status note is shown ("AI 사용량이 모두 소진되었습니다"). Recording continues.
- Final runs from the queue's `onTranscribed`. If the AI fails, the map is untouched (Task 6 sets `done` + error).

**Routes:**
- `src/app/api/meetings/[id]/review/[itemId]/route.ts`: POST `{ action }`.
- The report and `mapId` are included in GET `/api/meetings/[id]`.

**Fake AI (`AI_FAKE=1`):**
- Each interim call returns a fixed report, plus a delta that adds one branch `테스트 주제 <n>` under the root. The branch is flagged `"테스트 확인"` and covers lines 1–1.
- The final call returns a review with one `fix` and a delta that rewrites `테스트 주제 1` to `테스트 주제 1 (정리)`.

- [ ] **Step 1: Write the failing tests:**
  - Report (`tests/services/meeting-ai.test.ts`):
    - `interim report saved and published`
    - `interim skipped when nothing new`: zero AI calls, map state vector unchanged.
    - `final report writes review; fix with non-matching original is dropped`
    - `accept fix updates segment text; revert restores`
    - `exhausted credit skips interim without stopping`: no map write either.
    - `long transcript is summarized in parts`: the fake counts calls, and each part's delta is applied in order.
  - Map, same file:
    - `interim call returns report and delta in one AI call`: 1 call; the new branch is stamped `editedKind "ai"`, `editedBy "meeting-ai"`, with `meetingSpan` from line 1.
    - `a human edit made while the AI call runs survives`: the fake AI blocks; a collab client edits an ai node's text; release; the text is the person's and `editedKind` is `"human"`; the result has `dropped` reason `stale` or `human`.
    - `final pass follows the same protection`: a human node is unchanged; an ai node is rewritten; names come from `speakerMap`.
    - `map write skipped when the map was deleted`: no `editMap` call; the report is still saved.
    - `meeting and MCP writes to one map are serialised`: through the shared `mapWrites`, a second job starts only after the first resolves.
    - `ensureMeetingMap: project, title, root layout`: the map is in `meeting.projectId`, the title is `회의: 주간회의`, and the root layout is `"right"`. A 200-character title is cut to 200. A creator without create rights gets null and the meeting status is unchanged. Two concurrent calls → one live map.
    - `upload meeting gets its map at the final pass`
    - `deleted meeting map is not recreated by a re-run`
    - `naming speakers replaces 화자n in ai nodes only`: the human node keeps `화자1`; the ai node's flag is kept.
    - `meeting-ai cannot sign in and is hidden from listUsers and searchUsers`
  - Delta (`tests/unit/meeting-map-delta.test.ts`):
    - `adds under ai, human and root parents`
    - `nested adds use refs`
    - `never rewrites a human node`: text, note and stamps unchanged; dropped `human`.
    - `never rewrites an unstamped node`: the root and a legacy node.
    - `never deletes a human node`
    - `does not delete an ai parent with a human child`: both remain; dropped `human-descendant`.
    - `deletes an ai subtree when every node is ai`
    - `skips a rewrite when live text differs from seen`: dropped `stale`.
    - `drops unknown ids and keeps the valid ops`: no throw; the valid ops are applied.
    - `caps ops per refresh and drops the rest`: the 16th add is dropped as `cap`.
    - `identical rewrite writes nothing`: `editedAt` unchanged.
    - `refresh never moves existing nodes`: after a full delta, every pre-existing node keeps `parentId` and `order`.
    - `flags only ai nodes`: a flag on a human node is dropped; a flag on a new node is set.
    - `stops adding at MAX_MAP_NODES`: dropped `map-full`.
  - Stamper (`tests/unit/stamps.test.ts`):
    - `human text edit clears flag`
    - `human note-only or layout edit keeps flag`
    - `ai rewrite that writes flag in the same transaction keeps it`
    - `ai text rewrite without flag clears it`
    - `writing flag alone does not restamp`
  - W context (`tests/services/ai.test.ts`):
    - `organize on a meeting map sends the branch's transcript span`: the prompt contains a segment inside the span ±15 s, not one outside, and marks "(방금 고친 가지)".
    - `leaf without children organizes its parent and returns targetId`
    - `no transcript for a user without meeting view access`
    - `no transcript when meetings are disabled`
    - `plain map organize is unchanged`
  - Graph (`tests/unit/meeting-map-graph.test.ts`): no file under `src/app/**` or `src/components/**` imports `@/server/meetings/ai` or `@/server/meetings/map-writer`.
  - Flag: `review route is 404 when meetings are disabled`.
- [ ] **Step 2: Run them; expect them to fail.**
- [ ] **Step 3: Implement.** Add the migration with `npm run db:generate`, plus the hand-appended INSERT; check `drizzle/meta/_journal.json` lists `0006_meeting_map`.
- [ ] **Step 4: Run the tests, the existing `tests/services/ai*.test.ts`, `tests/services/mcp*.test.ts`, the collab/stamp tests and `npm run typecheck`. Expect PASS, with no regressions.**
- [ ] **Step 5: Commit**: `feat(meetings): AI interim and final reports with red/blue review and the meeting mind map`

---

### Task 8: Meeting pages (with the meeting mind map)

**Files:**
- Create:
  - `src/app/(app)/meetings/page.tsx`: list by project, the pending-upload banner, and 「새 회의」.
  - `src/app/(app)/meetings/new/page.tsx`: project, title, attendees (members multi-select + free names), and 「녹음 시작」 / 「녹음 파일 올리기」.
  - `src/app/(app)/meetings/[id]/page.tsx`
  - `src/components/meetings/{LiveTranscript,ReportPanel,ReviewList,SpeakerNamer,UploadPanel,StatusBadge,RecordBar,MeetingMapPane}.tsx`
  - `src/app/api/meetings/[id]/audio/route.ts`: `GET ?startMs=&endMs=` returns a wav slice of at most 10 s from `audio.wav`. View access is enough.
  - `src/app/api/meetings/warm/route.ts`: POST. Requires manage access in at least one project, then calls the STT `POST /warm` and ignores failures.
- Modify:
  - `src/components/shell/AppShell.tsx`: the nav item `{ href: "/meetings", label: "회의", Icon: Mic }`. Show it only when `meetingsEnabled()`.
  - The project page: a "회의" link filtered to that project, also flag-gated.
  - `src/components/mindmap/MapEditor.tsx`:
    - Add the prop `embedded?: boolean`. It hides the back link and title bar, fills its container, and keeps toolbar, shortcuts and collab.
    - The W handler applies organize output to `targetId ?? nodeId` (Task 7).
  - `src/components/mindmap/MindNode.tsx` / `nodeVisuals.ts`: a node with `flag` gets the light-red background token `--node-flag-bg`. Define the token for the white, dark and mix themes, and keep it distinct from the purple/orange 최근 수정 borders.
  - `src/components/mindmap/SidePanel.tsx` (note panel) and the node tooltip: show "확인 필요: <flag.reason>" above the note when `flag` is set.
  - `.env.e2e`: `STT_FAKE=1`, `MEETING_DIR=runtime/e2e-meetings`, `MEETING_INTERIM_SEC=2` (R2: here, not Task 10).
- Test: `tests/e2e/meetings.spec.ts`. Chromium is launched with `--use-fake-ui-for-media-stream --use-fake-device-for-media-stream`.

**Interfaces:**
- Consumes:
  - `meeting.mapId` from GET `/api/meetings/[id]`. It is set by Task 7's `ensureMeetingMap` on the `ready → recording` transition, and for uploads at the final pass. The page never creates the map.
  - The existing map access via `getMapSummary`. The meeting map follows its project, so a project viewer gets a read-only map.
  - `useMeetingRecorder` (Task 4).
- Ledger:
  - R2 (`.env.e2e` above).
  - R3/R7: `SpeakerNamer` is many-to-one; several 화자 may map to one attendee.
  - Carry-in g: every page calls `notFound()` when `!meetingsEnabled()`, and every new route calls `assertMeetingsEnabled()`.

**Page behaviour (`/meetings/[id]`):**
- Layout:
  - Desktop and tablet-landscape: two columns. On the left are transcript, report and review. On the right is `MeetingMapPane`, which embeds `MapEditor` with `embedded` for `meeting.mapId`, plus a 「맵 크게 보기」 link to `/maps/<mapId>`.
  - Narrower screens: tabs 「받아쓰기」 / 「맵」.
  - While `mapId` is null and the status is `ready`, the pane shows "녹음을 시작하면 회의 맵이 만들어져요". The page picks up the id from the next `status` event, because the SSE `status` event carries `mapId`. It shows "회의 맵을 만들지 못했어요" when the meeting is past `ready` with no map.
- The map updates live through the normal collab connection. AI refreshes arrive as Yjs updates, so no extra event is needed. A human can edit the map at any time. Red branches show their reason in the note panel.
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
  - `SpeakerNamer`: each 화자n gets a dropdown of attendees (many-to-one) and plays a 3-second sample from that speaker's first segment via `GET /api/meetings/[id]/audio?startMs=&endMs=` (manage + view, wav slice).
  - `ReviewList`: 🔴/🔵 items with 수락 / 되돌리기.
  - Export buttons (Task 9).
- Live updates come from `EventSource('/api/meetings/[id]/events')`. Task 8 adds `mapId` to the `status` event payload in `events.ts`.

- [ ] **Step 1: Write the failing e2e tests:**
  - `editor records 3 s with fake mic, sees live lines, ends, reaches done with report` (fake STT + fake AI)
  - `viewer sees meeting but no record button`; the map pane is visible and read-only (no editable node).
  - `upload wav shows progress then 완료`; the map pane then shows the `회의:` map built by the final pass.
  - `name speakers updates transcript labels`
  - `meeting map appears beside the transcript and gains a branch`: after 「녹음 시작」 the pane shows the root `회의: <title>`. Within 10 s (`MEETING_INTERIM_SEC=2`), a node `테스트 주제 1` appears with the light-red background, and the note panel shows "확인 필요: 테스트 확인".
  - `fixing a red branch's text clears the red`: edit `테스트 주제 1` text → the background is no longer red. The next refresh does not rewrite it: after 2 more ticks the text is still the person's.
  - `meetings pages are 404 when meetings are disabled` (a unit or route test with the env unset, since e2e runs with `STT_FAKE=1`)
- [ ] **Step 2: Run `npm run e2e -- meetings.spec.ts`; expect it to fail.**
- [ ] **Step 3: Implement.** Follow the existing shadcn/ui + Tailwind style and the `/schedule` page structure.
- [ ] **Step 4: Run the e2e on the desktop and tablet-landscape projects, plus the existing map editor e2e (the `embedded` prop must not change `/maps/[id]`). Expect PASS.**
- [ ] **Step 5: Commit**: `feat(meetings): meeting list, new meeting, live and result pages with the meeting map`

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
- The export route calls `assertMeetingsEnabled()` first (carry-in g).
- [ ] **Step 1: Write the failing tests:**
  - `tree has the five sections in order`
  - `docx and pptx buffers start with PK and contain the title`
  - `export before report gives CONFLICT`
  - `non-member gets NOT_FOUND`
  - `export is 404 when meetings are disabled`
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
  - `src/app/(app)/admin/settings/` page: a "회의" section, shown only when `meetingsEnabled()`.
  - `src/server/meetings/service.ts` (`meetingSettings`), plus the monthly checks in `audio-socket.ts` and the upload route: **R14**. `monthlyMinutesPerUser = 0` means "no limit". Fix the clamp so 0 is kept, and skip the monthly check when it is 0.
  - `src/app/api/health/route.ts`: add `stt: boolean`.
  - `.env.example`: `STT_URL`, `STT_FAKE`, `STT_SECRET` (R12: Node sends it as `X-STT-Key`; the STT service requires it when set), `MEETING_DIR`, `FFMPEG_PATH`, `MEETINGS_ENABLED` (off until launch), `MEETING_INTERIM_SEC` (honoured only with `STT_FAKE=1`).
  - `.env.e2e`: only verify the Task 8 lines are present (R2).
  - `docs/runbook.md` (or the existing ops doc):
    - start `stt\start-stt.cmd` in its own terminal ("mindmap stt")
    - order: STT then web
    - ffmpeg path
    - set the same `STT_SECRET` for both processes
    - the NAS reverse proxy must allow WebSocket on `/meeting-audio`, the same as `/collab`
    - the `meeting-ai` system user (migration 0006) must not be deleted or unbanned
- Interfaces / ledger: R14 (above), R12 (`STT_SECRET`), R2 (verify only), carry-in g (settings section flag-gated).
- Test: extend `tests/services/settings*.test.ts`:
  - `meeting settings round-trip and reject out-of-range`
  - `monthly limit 0 means unlimited` (R14): with 0 set, a user with 10,000 minutes used can still start a meeting, and `meetingSettings` returns 0.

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
