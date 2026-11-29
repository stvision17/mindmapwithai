# SDD ledger — plan: E:\webServer\StvisionMindmap-p2\docs\superpowers\plans\2026-11-28-phase2a-meeting-minutes.md

Spec: E:\webServer\StvisionMindmap-p2\docs\spec.md (§7). Branch phase2-meeting, base 20952e1. User approved 2026-11-28 ("이대로 진행"). No push/merge/deploy without asking.

## Preflight scan
| Rows | Produces / consumes | Finding |
|---|---|---|
| T1 self | gpu smoke "CER vs known script < 10%" | script text lives in E:\webServer\StvisionSTT\make_sample.ps1; implementer embeds it as fixture text. OK |
| T1→T3 | STT HTTP/WS API → SttClient | consistent (`maxSpeakers`, `/warm`, `/live`, `/jobs`) |
| T2→T3 | schema hasGaps/lastSeq, meetingSettings → limits | consistent |
| T3↔T4 | audio-token response | T3 Files says `{ token }`, T4 needs `{ token, limitSec, warnSec, startedAt }` → Ruling R1 |
| T3→T5 | onRecordingFinished hook via runtime | consistent (runtime field) |
| T3/T5→T6 | queue wires `getRuntime().onRecordingFinished = queue.kick` | consistent |
| T6→T7 | onTranscribed hook | consistent |
| T7→T3 | T7 modifies audio-socket (interim timer) | sequential, OK |
| T8↔T10 | .env.e2e STT_FAKE/MEETING_DIR needed by T8 e2e, added in T10 | Ruling R2 |
| T8↔T1/T3 | /api/meetings/warm route in T8 Files | OK |
| T9 self | uses filename.ts helper | OK |
| T10 self | docs/runbook.md "or existing ops doc" | implementer finds the doc |

- Ruling R1: audio-token route returns `{ token, limitSec, warnSec, startedAt }` from Task 3 on — T4 depends on it — cost if wrong: one route shape change.
- Ruling R2: Task 8 adds `STT_FAKE=1` and `MEETING_DIR=runtime/e2e-meetings` to .env.e2e (T10 then only verifies) — e2e cannot run otherwise — cost: none.

## Progress

Task 1: dispatched (BASE 20952e1, implementer a62d054fd86aa2187, opus)
Task 1: implementer DONE_WITH_CONCERNS (ccaad01, 84be102). p90 3 sessions 1.40 s → maxConcurrent stays 3. SINGLE_SPEAKER_COS 0.5. Review dispatched (a1a9c7e1e3347df73, opus).
- Ruling R3: real one-person recordings may be over-split (no threshold separates them) — accept; SpeakerNamer allows mapping several 화자 to one attendee (many-to-one), so the user can merge — cost: an extra click on solo memos. Tell Task 8 implementer: mapping is many-to-one.
- Note: another GPU workload (WanGP, :7860) was at 100% GPU during Task 1; real-meeting run_job E2E not measured. Re-run scratchpad meet_job.py later; tell user GPU sharing affects live STT.
Task 1: review → Needs fixes (2 Important, 9 Minor). Review head 84be102.
- Ruling R4 (I1, plan-mandated single-speaker threshold): keep SINGLE_SPEAKER_COS=0.5 as calibrated; Node sends maxSpeakers = attendee count (1 attendee → 1, which skips ECAPA), and SpeakerNamer mapping is many-to-one so over-split speakers can be merged — spec §7.9 says N is estimated; a second signal is not specified — cost if wrong: solo memos without attendees show 2 speakers until named.
- I2 (latency metric favourable) → fix round 1.
- Task 1: minor (deferred): M3 batch can starve under continuous live load (gpu.py:592)
- Task 1: minor (deferred): M4 silence trim keeps only 1 s; 2–3 s safer (live.py:815)
- Task 1: minor (deferred → carry to Task 3): M5 WS close 1011 on decode failure is the contract; end() flush failure not routed via fail() (live.py:956)
- Task 1: minor (deferred): M6 bare except:pass in _safe_warm/idle_unloader, no logging (app.py:223,252)
- Task 1: minor (deferred): M7 send failure in _loop never retrieved (live.py:946)
- Task 1: minor (deferred): M8 idle-unload race at job start (app.py:217)
- Task 1: minor (deferred): M9 sklearn graph-not-connected warning in test_diarize output
- Task 1: minor (deferred): M10 loosened timing test < 2×window (test_gpu_share.py:1368)
- Task 1: minor (deferred): M11 digit-only segments ("111") dropped by repeated-syllable rule (text_filter.py:1020)
Task 1: fix round 1/5 (I2 addressed by implementer: oldest-sample p90 3 sessions 1.71 s GPU free → maxConcurrent 3; commit e638a22; re-review pending). New implementer concerns: A batch window holds GPU 7 s (> 5 s live target), B job's own segments give N=4 on 3-person meeting.
- Ruling R5 (A): windows ≤ 20 s, longest lock hold target ≤ 3 s — spec live target 5 s binds — cost: slightly slower full pass.
Task 1: fix round 2/5 dispatched (A, B).
Task 1: fix round 2/5 (A, B fixed by implementer, commit 655e13b; 20 s windows, longest hold 2.23 s; MIN_CLUSTER_FRAC 0.02 → N=3 on real meeting via run_job). Implementer concern "3 clusters ≠ CLOVA's people": Controller note — user confirmed 3 speakers and CLOVA merged two into 참석자 A; our split of 참석자 A into two clusters matches the user's account; CLOVA's 참석자2/5/6 (8 utts) are CLOVA noise. Not a defect.
Re-review (I2, A, B) dispatched.
Task 1: re-review Approved (I2, A, B addressed).
Task 1: minor (deferred): M12 speaker_labels recluster could yield empty cluster → NaN centroid (unguarded)
Task 1: minor (deferred): M13 test_gpu_share.py test placed above imports
Task 1: complete (commits 20952e1..655e13b, review clean after 2 fix rounds)
- Ruling R6: user asked (2026-11-28) that meetings grow a mind map live; Task 2 adds nullable `meeting.mapId → map (set null)` now so no extra migration later; Tasks 7/8 will be re-planned for the map — cost: an unused column if the design changes.
- Ruling R7: setSpeakerNames is many-to-one (several speaker indices may map to one attendee) — over-split speakers must be mergeable (R3, Task 1 real-meeting finding).
Task 2: dispatched (BASE 655e13b, implementer ae9caddfe5a2e543e, sonnet). R7 refined: speaker mapping stored as meeting.speakerMap jsonb; meeting_attendee.speaker dropped.
Task 2: implementer DONE_WITH_CONCERNS (4741677). Controller: replaced node_modules junction (pointed at PROD folder — later npm installs would have modified prod) with real npm ci; ran next typegen; typecheck clean.
Task 2: review Approved.
Task 2: minor (deferred): updateMeeting not in a transaction; speakerMap read-before-write race
Task 2: minor (deferred): monthlyMinutesUsed month boundary in server-local tz vs DB tz
Task 2: minor (deferred): no attendee count cap / dedupe
Task 2: minor (deferred): coverage gaps (viewer PATCH/DELETE, non-member attendee userId, soft-deleted access, admin, updateMeeting, route-level 404)
Task 2: complete (commits 655e13b..4741677, review clean)
Task 3: dispatched (BASE 4741677, implementer a3d64c06c4c07c4f1, opus). Carried M5 (1011 contract) into dispatch.
Task 3: implementer DONE_WITH_CONCERNS (6db39ac, 3c20037).
Task 3: review → Needs fixes (3 Important). Review head 3c20037.
- Ruling R8 (I1/I2, data loss): never ack a frame that is not stored — reply {type:"drop",seq,reason} instead; lost-device deadline starts no earlier than startedAt+limitSec (offline device may still be recording) ; after a lost-device finish, accept tail seqs > lastSeq within the bound, raise lastSeq, re-assemble, requeue; seq bound = hardCapSec + 60 (chunk count, independent of server elapsed time, since the client numbers chunks from its own start and may buffer before first connect); finish:<n> clamped to same bound — spec §7.5 (acked = safe) binds — cost: a forged client can make up to 3 h of silence per meeting (bounded).
- I3: failed late re-assembly must stay dirty and be retried.
Task 3: minor (deferred): states map never pruned (audio-socket.ts:394,424)
Task 3: minor (deferred): destroyed during auth → raw socket not destroyed (:475)
Task 3: minor (deferred): monthly minutes ignore in-progress recordings
Task 3: minor (deferred): shutdown budget can exceed 8 s (collab 5 + audio 3 + 1)
Task 3: minor (deferred): events SSE checks access only at open
Task 3: minor (deferred): empty 4-byte frame stores 0-byte chunk → later audio shifts (:330)
Task 3: minor (deferred): live timestamps assume 1 s chunks
Task 3: minor (deferred): non-member 4404 path and HTTP routes untested
Task 3: carry to Task 6: requeue of a meeting that is done/processing; EPERM on audio.wav rename while STT job reads it
Task 3: fix round 1/5 dispatched.
Task 3: fix round 1/5 (implementer: I1, I2, I3 + R8; commit 5a4c224); re-review dispatched (a656e8debf7a86581).
Task 3: minor (deferred): while assembly keeps failing meeting stays `recording` and holds a concurrency slot
Task 3: carry to Task 6: assemble to a versioned file or avoid renaming over audio.wav while an STT job reads it (EPERM)
Task 3: re-review round 1: I1/I2/I3/R8 ADDRESSED; 2 new Important (unbounded `recording` on persistent assembly failure; DB update after assemble not retried).
- Ruling R9: first failure → error text + status event; after 3 consecutive failures → `failed` (slot released) while retries continue; later success requeues and clears error — cost: a meeting may flip failed→queued later (visible, harmless).
Task 3: minor (deferred → Task 4): browser must handle {type:"drop"} (keep chunk, don't retry forever); `stop:ended` ≠ queued.
Task 3: minor (deferred → Task 6): restart recovery for meetings stuck `recording` with endedAt set (retry state in memory only).
Task 3: fix round 2/5 dispatched.
Task 3: fix round 2/5 (implementer: 2 Important + R9; commit ac312a8). Re-review dispatched.
Task 3: carry to Task 6: restart recovery must pick up `failed`/`recording`-with-endedAt meetings whose chunks are on disk (re-assemble).
Task 3: re-review round 2: F1/F2/R9 ADDRESSED; 2 new Important (no status guard in reportAssemblyFailure; `failed` reopen not limited to assembly failures).
- Ruling R10: status/error writes only for `recording` or assembly-failed `failed` (conditional UPDATE); token/socket accept `failed` only with ASSEMBLY_RETRY_ERROR — cost: none.
Task 3: minor (deferred): token issued for failed meeting after restart → socket CONFLICT; finish-guard retry every tick without backoff.
Task 3: fix round 3/5 dispatched.
- User rule (2026-11-28): after each task passes review, an extra Fable-model review gate before the next task. Applied retroactively to Tasks 1-2.
Task 3: fix round 3/5 (implementer: R10; commit 22d6f04). Re-review dispatched.
Task 3: re-review round 3 Approved (G1, G2, R10). Fable gate dispatched on 4741677..22d6f04.
Fable gate Tasks 1-2: Task 1 Proceed with required follow-ups; Task 2 Proceed with one schema fix.
- Ruling R11 (supersedes R4): single-speaker test = cosine between centroids of a k=2 split (share-independent), calibrated on solo vs meeting; Node sends maxSpeakers=null when < 2 attendees — a wrong merge cannot be undone by the user, an over-split can — cost: solo memos may show 2 speakers until merged.
- Ruling R12: live decode ≤ 30 s of buffer per lock hold (reconnect backlog); batch window gets a turn after waiting ≥ 10 s; before loading large-v3 check free VRAM (fallback turbo), load errors visible in /health; shared secret header from env STT_SECRET required on all STT endpoints (Node sends it), reject requests carrying a browser Origin; repeated-syllable drop only when the text has no spaces ("네 네 네" kept).
- Ruling R13 (Task 2): unique (meetingId, kind, seq) on meeting_segment, migration 0003 amended (unreleased); writers upsert/delete-then-insert in a transaction; carry to Task 6: replacing final segments clears speakerMap in the same transaction; job 404 after STT restart = resubmit; never show raw job error strings.
Task 1: Fable fix round dispatched (resume a62d054fd86aa2187).
Fable gate Task 3: Fix first (3 Important): (1) reused seq acked-not-stored → server sends {type:"hello", nextSeq, mode} on attach (and nextSeq in token response); (2) assembleWav bare catch treats EBUSY/EPERM as missing → only ENOENT is missing, rethrow others (R9 retry path); (3) stop:"ended" contract comments wrong → fix comments, add lastSeq+missing to ended. Also take minors: backpressure cap on per-meeting queue; skip live forwarding for chunks older than ~30 s; sweep .tmp leftovers; distinct 4429 reasons (concurrency vs monthly).
Task 3: Fable fix round queued (after Task 1 Fable round; sequential commits). Protocol notes for Task 4 saved to task-4-protocol-notes.md.
Task 3: carry to Task 6: dedupe re-assembly requeues; restart recovery uses stored lastSeq not highestStored.
Task 3: minor (deferred): token in query string replayable 5 min — keep out of proxy logs.
Task 1: Fable fix round done (907fcda): 30 s live holds, R11 centroid rule (threshold 0.75), VRAM guard (large-v3 needs 5000 MiB free), batch turn after 10 s, Origin→403, X-STT-Key when STT_SECRET set, "네 네 네" kept, install marker. Implementer suggests maxSpeakers=1 for single attendee — Controller: R11 stands (null when < 2 attendees): over-split is repairable, a wrong merge is not.
Carry to Task 3 fix: Node STT client must send X-STT-Key (env STT_SECRET) on HTTP and WS upgrade, never forward browser Origin.
Task 2: Fable fix round dispatched (resume ae9caddfe5a2e543e): unique segment index (0003 amended), replaceFinalSegments clears speakerMap, minors (settings clamp, tx, delete guard, input validation, attendee index).
Task 2: Fable fix round done (b8c5e91). Note: secureCookies.test.ts flaked once under full-suite load (passed alone) — minor (deferred), watch.
Task 3: Fable fix round dispatched (resume a3d64c06c4c07c4f1): hello/nextSeq, ENOENT-only missing, ended{lastSeq,missing}+comments, X-STT-Key in Node client, minors (queue cap 1013, skip stale live forwarding, tmp sweep, 4429 reasons).
Task 2: Fable fix re-review Approved (b8c5e91).
Task 2: minor (deferred): saveFinals partial-conflict retry can reorder seq; drops silently after 5 attempts (no log)
Task 2: Fable gate closed.
Task 1: Fable-fix re-review: 6/7 addressed; CRITICAL deadlock in PriorityGpuLock batch-turn rule (wait with no holder). Fix round dispatched (+minors: clear last_load_error, reset _truncated, error on end() raise).
Task 1: minor (deferred): forced commits at 30 s chunk boundary may split a sentence; _free_vram_mb reads only first GPU.
Task 3: Fable fix round done (793e897). Stale-chunk skip omitted (already covered by seq > lastForwarded) — accepted.
- Ruling R14: meeting.monthlyMinutesPerUser = 0 means "no limit" (admin range 0–100000 per plan Task 10); fix the clamp in Task 10 — cost: none.
Task 3: minor (deferred): `missing` list in ended can be ~60 KB — send as ranges.
Task 3: Fable fix re-review Approved (793e897).
Task 3: minor (deferred → fix with Task 4 or 6): sendEnded calls storedSeqs which can throw EBUSY before assembleAndQueue → assembly skipped until next trigger; wrap or reorder.
Task 3: minor (deferred): hello nextSeq may lag queued frames from replaced socket (floor only); stt-client header spread drops Headers instances.
Task 3: complete (commits 4741677..793e897, review clean after 3 rounds + Fable round). Fable gate closed.
Task 1: lock fix re-review Approved (e928355); stress probes: no hang, mutual exclusion held.
Task 1: minor (deferred): _batch_due shared by batch threads — starvation rule assumes one looping batch thread (document).
Task 1: Fable gate closed. Tasks 1–3 done (HEAD e928355).
PAUSE 2A after Task 3 (user-approved order): next = design-map plan (spec docs/superpowers/specs/2026-11-28-design-map-layouts-themes-design.md) once the user approves it; then resume 2A at Task 4 using task-4-protocol-notes.md.

## Carry-in from the design-map plan (final review 2026-11-29) — read before amending 2A Tasks 7-8
- a. No reusable "ai-only" guard: meeting refresh must check editedKind==="ai" inside editMap fn for every text/note/delete write, including descendants before deleteSubtree.
- b. Person pressing W on an AI branch re-stamps moved nodes human (R1) — meeting map freezes progressively; decide if intended.
- c. Colour/layout/collapsed edits don't flip a node to human; "fixing the text clears the red" needs its own logic (clear on text change by human stamp).
- d. editMap fn must be defined in the server.ts module graph (not Next-bundled code) — two Yjs copies; keep meeting AI in server.ts graph (job queue).
- e. Per-map write queue lives in the MCP handler, not editMap — meeting AI needs its own serialisation or reuse it.
- f. AI actor needs a real user id (tooltip + updatedAt) — e.g. the `claude` bot user or a dedicated "AI" user.
- g. Meetings flag (MEETINGS_ENABLED) is per route — every new route, page and job must check it until launch.
- h. Next migration number is 0006.
- i. Root of a server-created map is unstamped → counts as human-protected.
- T1 M2: offline aiMark merge could stamp a later human edit ai — matters for meeting refresh.
- Design-map plan Task 4 binding: check map exists (not purged) before editMap.
Plan amended for meeting map (commit 0078ee8): b = W freezing is intended (moved nodes go human and stay protected, refreshes still add under them, new/relabelled W nodes stay ai); c = stamps.ts deletes `flag` when a stamped text change happens without `flag` written in the same tx (human fix clears; note/colour/layout keep; AI rewrite+reflag keeps); AI actor = dedicated system user `meeting-ai` (banned, no login, seeded in 0006), quota stays on the meeting creator.
Plan amendment 0078ee8 → Fable review dispatched (user asked: questions go to Fable).
Plan review fixes applied (commit bc1c012): Task 7 split into 7a/7b/7c with own gates; protection narrowed to editedBy=meeting-ai; removes bounded (5 live/20 final, never root); interim threshold = new final live segment + 30 s span (0 with STT_FAKE); meeting-ai guards incl. better-auth admin endpoints; types.ts + transitive graph test; per-meeting interim timer; mapId status event in 7b; flag props for client shell.
Plan review fixes bc1c012 applied (Fable approve-with-changes). Task 4: dispatched (BASE bc1c012, opus)
Task 4: implementer DONE_WITH_CONCERNS 6a55cd2..64b3c07. Carry to Task 6: restart recovery runs once at boot, no retry if DB not ready (add retry). Carry to Task 8: pending-upload banner + discard action for dropped chunks (else banner forever); mic-denied-after-hello recovery via resend()/start(); hint/warning/remainingSec UI.
Task 4 Fable: Fix first — 4 Important data-loss (IDB put failure drops chunk; cross-device reused seq acked unstored → byte compare + drop conflict; two tabs overwrite → navigator.locks + add; start() hangs if IDB fails) + minors. Fix round dispatched. Carry Task 8: banner hide while recording elsewhere; leave-page guard. Task 6 recovery retry must land before flag opens.
Task 4 fix r1: 14f9a29. Fable re-review dispatched.
Task 4 Fable re-review: Approve. Carry Task 8: show recorder `notice` (memory fallback), leave-page guard, discard action also covers conflict-dropped chunks. Task 4: complete (commits bc1c012..14f9a29)
Ruling R15: 2A tasks ship dark (MEETINGS_ENABLED off), so deploy them in batches at milestones (after Task 6 and after Task 10) instead of per task — avoids repeated downtime for invisible changes — cost if wrong: later discovery of a prod-only build issue.
Task 5: dispatched next.
Task 5: implementer DONE_WITH_CONCERNS 2b18af6. Carry Task 6: consider moving upload complete (assemble/probe/convert) into job queue; sweep abandoned upload parts. Carry Task 10: templated limit messages, FFMPEG_PATH in .env.example/prod, R14 clamp. Carry Task 8: upload UI (uploadRecording in src/lib/meetings/uploader.ts).
Task 5 Fable: Fix first — ffmpeg demuxer by content (HLS reads other meeting audio — security); forgeable/missing duration bypasses limits; resume splices different files; transient failures delete upload. Fix round dispatched. PRE-FLAG BLOCKERS carried to Task 6: abandoned-upload sweep, per-user upload bytes cap, global convert semaphore/job queue, delete files on deleteMeeting.
Task 5 fix r1: 43bbe04. Fable re-review dispatched.
Task 5 Fable re-review: Approve. PRE-FLAG blocker added to Task 6: per-meeting mutex around storeUploadPart meta read/clear/write (silent splice race); optionally CONFLICT for mismatched PUT while other upload active. Minor to Task 6: ffmpeg WAV header is 78 bytes (use -bitexact or threshold) — empty output never hits "no audio".
Task 5: complete (commits 14f9a29..43bbe04)
Task 6: dispatched next.
Task 6: implementer DONE_WITH_CONCERNS a7fb32e..fdc534d. Deviation: requeues done meetings on late chunks (R8 audio-preservation) — wipes speaker names; Fable to adjudicate.
Task 6 Fable: Fix first. Ruling R16 (Fable, amends R13): keep done-meeting requeue on late audio (R8) but carry speaker names by time overlap (≥50%) inside replaceFinalSegments; a failed re-run of a meeting with finals stays `done` + JOB_FAILED_MESSAGE; processing rerun mark as built — cost if wrong: occasional misnamed speaker.
Important: I-1 job no-progress deadline 30 min; I-2 persist lastSeq for late chunks + recover live meetings with newer chunks; I-3 lost rerun mark race. Minors listed. Fix round dispatched.
Carry to 7b/8: re-run replaces report+map delta (never appends), skip AI report if final text unchanged, per-meeting regeneration bound (cost), UI "re-transcribing" state.
Minor (deferred): orphaned STT jobs on stop (no cancel); orphan folders without meeting row never swept.
Task 6 fix r1: c999f98 (I-2 stale signal: chunks dir mtime > audio.wav OR no audio.wav OR durationMs < lastSeq*1000; boot sweep keeps upload tmp <10 min). Fable re-review dispatched.
Task 6 Fable re-review: Approve. Minors (carry): stall deadline counts STT `queued` state (orphan ahead → false stall) — consider excluding queued; hasGaps stays true after recovery fills holes; nonstandard short chunks re-assemble every boot (bounded by 7b skip-if-unchanged).
Task 6: complete (commits 43bbe04..c999f98)
Deploy (2A milestone 1): release = merge c999f98 (2A Tasks 4-6, dark). npm ci, no new migration. health ok, MCP ok. Task 7a next.
Task 7a: dispatched (BASE c999f98, opus)
USER (2026-11-29 ~06:00, map comments): 「확인함」 approval button wanted → plan Global Constraints amended: human deletion of `flag` is a stamped change (human) → node protected; 7a stamper + test, 8 button + e2e (sent to 7a implementer). W-freeze explained on map. "main 합쳐" requested — local merge blocked by permission classifier; asked user in chat. Idea branches the user said they added are NOT in the server doc (likely typed during 06:00–06:06 deploy downtime, then tab closed).
Task 7a: implementer DONE_WITH_CONCERNS 242eb39..8c87ece (incl. 확인함 stamper rule). Note: test suite timeouts at default parallelism (~20 PGlite tests) — baseline too; consider maxWorkers cap.
Task 7a Fable: Fix first — F1 same-reason re-flag lost on rewrite; rulings: shared flags cap, truncate bad reason, leaf system-user.ts, setMemberRole guard, vitest maxWorkers. Carry 7b: admin AI per-user guard, F5 lines-only rewrite updates meetingSpan. Carry 8: 확인함 deletes key. DEPLOY NOTE: migration 0006 must run before new code starts. Fix round dispatched.
Task 7a fix r1: 68cfca7. Fable re-review dispatched. (mcp delete_branch intermittent failure seen once — watch)
Task 7a Fable re-review: Approve. Carry 7b: truncate flags[] reason >200 like adds; admin AI per-user settings guard for meeting-ai; lines-only rewrite updates meetingSpan; also from Task 6: re-run replaces report + map delta (never appends), skip AI report when final text unchanged, per-meeting regeneration bound. mcp delete_branch flake: possible collab unload/reload race between editMap calls (server.ts:306-318) — capture message next time.
Task 7a: complete (commits 5865b86..68cfca7)
Task 7b: dispatched next.
Task 7b: implementer DONE_WITH_CONCERNS 1080a15..38ba2b3. Migration 0007 (final_hash, final_runs) — DEPLOY: migrate before start. MAX_FINAL_REPORTS=5. PRE-FLAG: real-API smoke on a long meeting (timeouts 120s). Carry Task 8: merge status events (not replace), show status.note AI_SPENT_NOTE, refetch detail on done. Concern: multi-part final failing mid-way leaves earlier parts' map branches; interim timer not restarted by recover().
Task 7b Fable: Fix first — I-1 failed finals never counted (cost loop); I-2 final uses client defaults (120s, 2 retries). Rulings: partial multi-part accept; recover timers accept; duplicate/hash accept. Carry 7c: report text keeps 화자n after rename. Pre-launch: separate meeting AI budget; real-API smoke. Fix round dispatched.
Task 7b fix r1: 72a0a23 (0007 regenerated, adds meeting.map_linked_at; final 300s/1 retry). Fable re-review dispatched.
Task 7b Fable re-review: Approve. Carry Task 10: give back final attempt on unbilled failures (AI_LIMIT/AI_EXHAUSTED/restart) or admin reset; pre-flag smoke measures queue blocking (~10 min/part worst). Note: dev/e2e DBs that applied old 0007 must be recreated.
Task 7b: complete (commits 68cfca7..72a0a23)
Task 7c: dispatched next.
Task 7c: implementer DONE_WITH_CONCERNS bd36024. PRE-FLAG carry Task 8: client W on short leaf of meeting map + apply to targetId ?? nodeId (single and batch) + preview target label — must ship together. Concerns: rename one-way; report rename not transactional; root-target regroup of whole map; Fable to rule.
Task 7c Fable: Fix first — I-1 report rename race overwrites newer final permanently (row lock). Rulings: dark ship OK; one-way rename accept (copy in Task 8); root/long-parent fallback → null. Carry Task 8: SpeakerNamer copy, e2e rename→map, leaf W + targetId apply together. Fix round dispatched.
Task 7c fix r1: 6bec3a9. Fable re-review dispatched.
Task 7c Fable re-review: Approve. PRE-FLAG: real-Postgres smoke of rename vs saveFinal lock.
Task 7c: complete (commits 72a0a23..6bec3a9)
Task 8: dispatched next.
Task 8: implementer DONE_WITH_CONCERNS 74dcd87..e6d1717 (item 7 alone in 74dcd87). Controller checked done-page screenshot: transcript, report, speaker namer w/ one-way copy, review, map pane. Carry Task 10: cap Playwright workers (12 workers → mass timeouts on this PC). GET detail now returns segments.
Task 8 Fable: Fix first — I-1 ?start=1 auto-starts recording from a link (privacy) → one-shot sessionStorage marker. Minors M-2 M-3 M-5 in round. Carry Task 10: M-1 warm only live ready/recording; cap Playwright workers. Fix round dispatched.
Task 8 fix r1: 71e5591. Carry Task 10: /warm callable by any active user (personal project manage) — require a meetingId with manage access + rate limit; with M-1.
Task 8 Fable re-review: Approve. Carry Task 10: autostart marker timestamp (ignore >30 s).
Task 8: complete (commits 6bec3a9..71e5591)
Task 9: dispatched next.
Task 9: implementer DONE b56315f.
Task 9 Fable: Fix first — long title loses extension (filename cut at 120). + speakerless merge minor. Rulings: review items not exported / interim CONFLICT / KST date — accept. Fix round dispatched.
Task 9 fix r1: c4198bc (shared contentDisposition keeps extension). Fable re-review dispatched.
Task 9 Fable re-review: Approve. Task 9: complete (commits 71e5591..c4198bc)
Task 10: dispatched next.
Task 10: implementer DONE_WITH_CONCERNS 16cb3d0..35b6f0f. Give-back on unbilled AI failures (not restarts). Runbook §14 meetings launch checklist. Lint fails at baseline (lints .next-e2e + 3 src errors pre-existing).
Task 10 Fable: Approve. Minors for final wave: RUNBOOK add final_runs reset SQL, §14 add Ctrl+C shutdown budget / token-in-query proxy logs / no STT_FAKE/AI_FAKE in .env.prod, deploy section: migrate 0006/0007 BEFORE start at this deploy; audio-socket maxSeq use max(hardCapSec, m.limitSec); start-stt refuse when MEETINGS_ENABLED=1 and no secret; re-run meeting e2e after 35b6f0f. Usage: hide meeting_* model rows while flag off.
Task 10: complete (commits c4198bc..35b6f0f). ALL 2A TASKS DONE. Next: 2A final whole-branch review.
2A FINAL REVIEW (fable): Ready for dark deploy. I-1 full e2e + flag-off smoke before deploy; I-2 deploy when nobody edits; I-3 maxSeq; I-4 SSE access re-check (ruling: re-check every 60 s); I-5 §14 lines; M-2 hide rows; M-3 tests. One fix wave dispatched.
2A final fix wave: d2c51de..4603bf3. Full e2e 233 pass/0 fail at 4 workers; flag-off smoke PASS. Deploy procedure §8-1 (staging build + robocopy swap). Re-review dispatched.
2A final fix re-review: Approve for dark deploy. Deploy (2A milestone 2): release = merge 4603bf3, §8-1 staging build + robocopy swap (rc 3), BUILD_ID match, migrate 0006/0007, start. health {ok,stt:false}, login 200, meeting-ai row banned, .next-staging removed and page reload OK. Design map updated (2A → 완료 꺼둠; launch checklist in 진행 중; rulings in 사용자 확인 필요). PLAN 2A COMPLETE (dark).
