# 음성회의로 전환 (기존 맵에 회의 붙이기) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A meeting (live or upload) can be created on an existing map instead of a new one, from the new-meeting form or from a map row's 「음성회의로 전환」 button.

**Architecture:** `createMeeting` takes an optional `mapId`; it validates the map and links it at creation (`mapId`, `mapLinkedAt`, new `mapAdopted`), so `ensureMeetingMap` never makes a new map and the rest of the meeting pipeline runs unchanged. `writeMeetingMap` saves a 「회의 전 (자동 저장)」 version (and clears stale node spans) before the meeting AI's first write to an adopted map. Deleting an adopted meeting leaves the map.

**Tech Stack:** Next.js app router, Drizzle/Postgres (migrations in `drizzle/`), Yjs, vitest (`tests/services`, `tests/unit`), Playwright.

**Spec:** `docs/superpowers/specs/2026-12-11-meeting-existing-map-design.md`

## Global Constraints

- One map = at most one non-deleted meeting. Enforced in the DB (partial unique index on `meeting(map_id) where deleted_at is null`).
- Eligible map: same project as the meeting, not deleted, viewer `can(access,"edit")`, no non-deleted meeting, outline ≤ `MAX_OUTLINE_CHARS` (40 000).
- Copy (exact): 「음성회의로 전환」, 「새 맵」, 「기존 맵」, 「이미 회의 맵이에요」, 「맵이 너무 커서 회의로 다듬을 수 없어요」, 「회의 전 (자동 저장)」, 「회의를 지울까요? 맵은 그대로 남아요.」
- Map title and root text never change on adoption.
- No heavy builds/e2e while the PC is short of memory: run unit/service tests per file; the e2e build waits for the user's go (same as the pending deploy).

## Review Focus

1. Two people adopt the same map at the same moment → exactly one meeting gets it; the other sees 「이미 회의 맵이에요」 (Task 1 test: unique-violation path).
2. Adopted meeting deleted, map adopted again → allowed; old spans don't show quotes from the new recording (Task 1 delete test + Task 2 span test).
3. Adopted map edited by people during a live meeting → the version is taken right before the AI's first write, once only, even with interim + final writes (Task 2 test: two writes → one version).
4. Map moved to another project / trashed between creation and first write → no version, no write (existing `otherProject`/`deletedAt` guards; Task 2 test).
5. A viewer-only member opens `/meetings/new?map=` → the map is not offered; the server refuses a hand-made request (Task 1 permission test).

---

### Task 1: Server — create a meeting on an existing map, delete keeps the map

**Files:**
- Create: `drizzle/0017_meeting_adopted_map.sql` (+ `drizzle/meta` via `npm run db:generate`)
- Modify: `src/server/db/schema.ts` (meeting table, ~line 234)
- Modify: `src/server/meetings/service.ts` (`createMeeting` :230, `deleteMeeting` :420)
- Create: `src/server/meetings/adopt.ts`
- Modify: `src/app/api/meetings/route.ts` (POST passes `mapId`)
- Modify: `src/server/meetings/context.ts` (:68)
- Test: `tests/services/meeting-adopt.test.ts`

**Interfaces:**
- Produces:
  - schema: `meeting.mapAdopted: boolean("map_adopted").default(false).notNull()`, `meeting.adoptSnapshotAt: timestamp("adopt_snapshot_at")`; index `meeting_map_live_uq` unique on `(map_id)` where `deleted_at is null`.
  - `export const ADOPT_TAKEN = "이미 회의 맵이에요"`, `export const ADOPT_TOO_BIG = "맵이 너무 커서 회의로 다듬을 수 없어요"` in `adopt.ts`.
  - `export async function adoptableMaps(db: DB, u: SessionUser, projectId: string): Promise<{ id: string; title: string; reason: string | null }[]>` — every non-deleted map of the project the user can edit, newest first; `reason` = ADOPT_TAKEN / ADOPT_TOO_BIG / null.
  - `export async function checkAdoptable(db: DB, u: SessionUser, projectId: string, mapId: string): Promise<void>` — throws `AppError("FORBIDDEN")` when not editable or other project or deleted, `AppError("CONFLICT", ADOPT_TAKEN|ADOPT_TOO_BIG)`.
  - `createMeeting(..., i: { ...; mapId?: string })`.

- [ ] **Step 1: Write the failing service tests** in `tests/services/meeting-adopt.test.ts` (follow `tests/services/meetings.test.ts` setup):
  - `createMeeting` with `mapId` of an editable map → row has `mapId === mapId`, `mapAdopted === true`, `mapLinkedAt` set; then `ensureMeetingMap(db, m.id)` returns `mapId` and the project's map count is unchanged.
  - second `createMeeting` on the same map → rejects with message `"이미 회의 맵이에요"`; two concurrent creates (`Promise.allSettled`) → exactly one fulfilled.
  - map of another project, a trashed map, a map where the user is only viewer → rejects (FORBIDDEN).
  - map whose outline exceeds 40 000 chars (seed with `writeMapDoc`-style long outline) → rejects with `"맵이 너무 커서 회의로 다듬을 수 없어요"`.
  - `adoptableMaps` lists the taken map with reason `"이미 회의 맵이에요"`, omits maps the user can't edit.
  - `deleteMeeting` on an adopted meeting → meeting `deletedAt` set, map `deletedAt` still null; then a new `createMeeting` on that map succeeds.
  - `deleteMeeting` on a normal meeting still trashes its map (existing behaviour).
- [ ] **Step 2: Run** `npx vitest run tests/services/meeting-adopt.test.ts` → FAIL (no `mapId` support).
- [ ] **Step 3: Implement.**
  - Migration adds the two columns and the partial unique index (hand-check the generated SQL).
  - `checkAdoptable`: `getMapAccess` + `can(…,"edit")`, `map.projectId === projectId`, not deleted, no non-deleted meeting with that `mapId`, outline length via `currentState(db, null, mapId)` → `Y.applyUpdate` → `meetingOutline(doc).length <= MAX_OUTLINE_CHARS`.
  - `adoptableMaps`: one query for the project's maps + a set of taken map ids; decode the doc for the size check only when `octet_length(ydoc) > 20_000`.
  - `createMeeting`: when `i.mapId` is given call `checkAdoptable` before the transaction and insert with `mapId`, `mapLinkedAt: new Date()`, `mapAdopted: true`; map a unique violation on `meeting_map_live_uq` to `AppError("CONFLICT", ADOPT_TAKEN)`.
  - `deleteMeeting`: when `m.mapAdopted`, skip `trashableMapId` and go straight to the guarded hide.
  - `context.ts`: return null when the newest meeting has `mapAdopted && !adoptSnapshotAt` (its spans may belong to an earlier meeting).
  - POST route: `mapId: typeof b.mapId === "string" ? b.mapId : undefined`.
- [ ] **Step 4: Run** the new test file and `tests/services/meetings.test.ts`, `tests/services/maps.test.ts` → PASS.
- [ ] **Step 5: Commit** `feat(meetings): create a meeting on an existing map; deleting it keeps the map`.

### Task 2: Server — version and span reset before the first AI write

**Files:**
- Modify: `src/server/meetings/map-writer.ts` (`writeMeetingMap` :31)
- Test: `tests/services/meeting-adopt.test.ts` (new `describe`)

**Interfaces:**
- Consumes: `meeting.mapAdopted`, `meeting.adoptSnapshotAt` (Task 1).
- Produces: `export const ADOPT_VERSION_LABEL = "회의 전 (자동 저장)"` in `map-writer.ts`.

- [ ] **Step 1: Failing tests** (use the fake collab/mapWrites deps the existing `meeting-ai.test.ts` uses):
  - adopted meeting, a map with a human node carrying a `meetingSpan`; `writeMeetingMap` twice (live then final) → exactly one `map_version` with label `"회의 전 (자동 저장)"`, `createdBy` = meeting AI user; `adoptSnapshotAt` set; the human node's text unchanged; its `meetingSpan` cleared; the delta's added node present.
  - non-adopted meeting → no such version.
  - adopted map trashed before the write → returns null, no version.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** inside the `mapWrites.run` callback, before `editMap`: read the meeting; if `mapAdopted && !adoptSnapshotAt`, claim with a conditional update (`set adoptSnapshotAt = now where id = ? and adopt_snapshot_at is null returning id`); if claimed, `insertVersion` with `currentState` and the label, and inside the same `editMap` fn delete `SPAN_KEY` from every node before `applyMeetingDelta`.
- [ ] **Step 4: Run** the file plus `tests/services/meeting-ai.test.ts`, `tests/unit/meeting-map-delta.test.ts` → PASS.
- [ ] **Step 5: Commit** `feat(meetings): save 회의 전 version before the first AI write to an adopted map`.

### Task 3: UI — map choice in 새 회의, 「음성회의로 전환」 in the map list

**Files:**
- Modify: `src/app/(app)/meetings/new/page.tsx` (load `adoptableMaps` per project; read `sp.map`)
- Modify: `src/components/meetings/NewMeetingForm.tsx`
- Modify: `src/components/maps/MapActions.tsx`, `MapTable.tsx`, `MapCards.tsx`, and the pages that render them (pass the meeting on/off reason they already compute for `NewItemMenu`)
- Modify: `src/components/meetings/MeetingView.tsx:210` (delete confirm)
- Test: `tests/e2e/meeting-adopt.spec.ts` (run when the user allows builds)

**Interfaces:**
- Consumes: `adoptableMaps`, POST `mapId` (Task 1), `ADOPT_TAKEN`/`ADOPT_TOO_BIG` copy.
- Produces: `NewMeetingForm` prop `projects[i].maps: { id: string; title: string; reason: string | null }[]`, prop `initialMapId?: string`; `MapActions` props `meetingStart: { href: string } | { off: string } | null` (null = no button).

- [ ] **Step 1: e2e spec** `tests/e2e/meeting-adopt.spec.ts`:
  - map list → the map row's button named 「음성회의로 전환」 → `/meetings/new` shows 「기존 맵」 checked, that map selected, title = map title.
  - choosing 「파일 올리기」 → meeting page; going back to the map list shows the 🎙 badge on the same map row and the map count unchanged.
  - a map with a meeting has no 「음성회의로 전환」 button; in the form's map picker it is disabled with 「이미 회의 맵이에요」.
  - meeting delete confirm on that meeting reads 「회의를 지울까요? 맵은 그대로 남아요.」, and after deleting, the map is still in the list.
- [ ] **Step 2: Implement.**
  - Form: radio 「새 맵」(default) / 「기존 맵」 + `Select` of the chosen project's maps (disabled options show `title — reason`); `initialMapId` preselects 「기존 맵」, that map, and fills the title with the map title when empty; changing project resets to 「새 맵」. POST body adds `mapId` only for 「기존 맵」.
  - Page: `initialMapId` from `sp.map` (UUID) when it is in the fixed/first project's list.
  - `MapActions`: `Mic` icon button, `aria-label="음성회의로 전환"`, link to `href`; with `off` it is `aria-disabled` with `title={off}` and a tap shows the reason (same pattern as feature-off buttons). Table/cards pass `null` when the row has a meeting or the viewer can't edit the map; `{ off }` when meetings are off / no bundle; else `{ href: /meetings/new?project=…&map=… }`.
  - MeetingView: adopted meetings use the new confirm copy (`m.mapAdopted` is in the detail).
- [ ] **Step 3: Verify** `npx tsc --noEmit -p .`; unit tests touching these components (`tests/unit/meeting-view.test.ts`, `one-list.test.ts`) pass. e2e: run only after the user OKs a build.
- [ ] **Step 4: Commit** `feat(meetings): 음성회의로 전환 button and map choice in 새 회의`.
