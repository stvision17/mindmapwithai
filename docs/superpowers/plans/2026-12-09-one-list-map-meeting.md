# 맵·회의 하나로 보이기 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show meetings as 🎙 rows inside the one map list, merge "new" into one 「새로 만들기」, make home the calendar (with the schedule table), and cut the sidebar to 홈 + projects.

**Architecture:** Data stays split (`map`, `meeting` tables, existing access checks). A server helper decorates `MapListItem`s with an optional `meeting` badge and returns extra meeting-only rows; list components render both. Old routes redirect. Map soft-delete/restore carries its meeting along by a shared `deletedAt` value.

**Tech Stack:** Next.js app router (server components), Drizzle/Postgres (PGlite in vitest), Tailwind, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-09-one-list-map-meeting-design.md` (read §4 and §8 D1–D8; they bind).

## Global Constraints

- Worktree `E:\webServer\StvisionMindmap-p2`, branch `phase2-meeting`. Never push, never touch `main`.
- No schema change in this plan (no migration).
- User-facing copy is Korean, 해요체, short. Reuse existing components (`StatusBadge`, `Panel`, `buttonVariants`, `Select`, `EmptyState`).
- `meetingsEnabled()` off ⇒ no 🎙 anywhere, no meeting-only rows, no recording entries (D2).
- 🎙 shown only when the viewer passes the meeting access rule = member of the meeting's project, or admin (same as `getMeetingAccess`).
- Row click: map, except status `recording` ⇒ `/meetings/{id}`. The 🎙 badge always links to `/meetings/{id}` (D3).
- Old URLs keep working: `/meetings` → `/maps` (keep `project`), `/schedule` → `/` (keep `view`, `project`, `month`, `maps`). `/meetings/{id}`, `/meetings/new` unchanged.
- Touch targets ≥ 44px on coarse pointers (`pointer-coarse:min-h-11`), as the codebase does.
- Never print `.env.prod` or secrets. Real meeting data is never used in tests.
- Checks per task: `npx tsc --noEmit -p .`, `npx eslint <touched files> --quiet` (3 known pre-existing errors elsewhere are fine), `npx vitest run <touched tests>`. E2E: build with `ENV_FILE=.env.e2e NODE_ENV=production NEXT_DIST_DIR=.next-e2e npx next build`, then run Playwright with a temporary `playwright.nobuild.config.ts` (`{...base, webServer: {...base.webServer, command: "node --import tsx server.ts", timeout: 120_000}}`) and delete it after; never commit it.

## Review Focus

1. A meeting whose map was moved to a project the viewer is not in: viewer sees a meeting-only 🎙 row in the meeting's project, not nothing (Task 1 test).
2. A map-only-shared user (map member, not project member) of a meeting map: sees the map, no 🎙, no `/meetings/` link in the HTML (Task 1 test + Task 2 e2e).
3. Deleting a map whose meeting is recording: refused with a clear message, nothing hidden (Task 6 test).
4. Restoring a map revives only the meeting hidden together with it, not one deleted earlier on its own (Task 6 test).
5. `/schedule?view=calendar&project=X&month=2026-11&maps=0` lands on the home with the same project, month, view and toggle (Task 4 e2e).

---

### Task 1: Meeting info on map lists (server)

**Files:**
- Create: `src/server/meetings/listing.ts`
- Modify: `src/server/services/maps.ts` (add optional field to `MapListItem`)
- Test: `tests/services/meeting-listing.test.ts`

**Interfaces:**
- Produces:
  - `MapListItem.meeting?: MeetingBadge` where `type MeetingBadge = { id: string; status: MeetingStatus }` (`MeetingStatus` from the meeting schema type).
  - `type MeetingOnlyRow = { id: string; title: string; status: MeetingStatus; projectId: string; projectName: string; isPersonal: boolean; updatedAt: Date }`
  - `withMeetings(db: DB, userId: string, maps: MapListItem[], o?: { projectId?: string }): Promise<{ maps: MapListItem[]; meetingOnly: MeetingOnlyRow[] }>` — returns `{ maps, meetingOnly: [] }` unchanged when `meetingsEnabled()` is false.

- [ ] **Step 1: Write failing tests** in `tests/services/meeting-listing.test.ts` (use `createTestDb`, `createUser`, `createProjectFor`, `createMap`; insert `meeting` rows directly with `mapId`, `projectId`, `status`, `title`; stub the flag with `vi.mock("@/server/meetings/flag", () => ({ meetingsEnabled: () => flagOn }))` where `let flagOn = true`):
  - `"a project member sees 🎙 on the meeting's map"` → `maps.find(m=>m.id===mapId)!.meeting` equals `{ id: meetingId, status: "done" }`; `meetingOnly` is `[]`.
  - `"a map-only member sees the map without 🎙"` (user added via `mapMember`, not `projectMember`) → `.meeting` undefined, `meetingOnly` `[]`.
  - `"a meeting without a map is a meeting-only row"` (`mapId: null`) → `meetingOnly` has one row with that id, title, status, project name.
  - `"a meeting whose map moved to another project the viewer can't see is a meeting-only row"` → row present, `projectId` = meeting's project.
  - `"deleted meetings never show"` (`deletedAt` set) → no badge, no row.
  - `"projectId option filters meeting-only rows"`.
  - `"flag off: nothing added"` (`flagOn = false`) → input maps returned with no `meeting`, `meetingOnly` `[]`.
- [ ] **Step 2: Run** `npx vitest run tests/services/meeting-listing.test.ts` — expect FAIL (module missing).
- [ ] **Step 3: Implement** `withMeetings`. One query: non-deleted meetings in projects where the user is a member (admins: all non-deleted projects), joined to project for name/isPersonal. For each: if its `mapId` is in the input `maps` ⇒ set badge; else ⇒ meeting-only row (filtered by `o.projectId` when given). No per-project query loop.
- [ ] **Step 4: Run** the test file — PASS. Run `npx tsc --noEmit -p .`.
- [ ] **Step 5: Commit** `feat(meetings): map lists carry a 🎙 badge; meetings without a visible map become rows`.

### Task 2: One list on screen; `/meetings` redirects

**Files:**
- Create: `src/components/meetings/MeetingBadge.tsx`, `src/components/maps/MeetingOnlyRows.tsx`
- Modify: `src/components/maps/MapRow.tsx`, `MapCards.tsx`, `MapTable.tsx`, `MapListView.tsx`; `src/app/(app)/page.tsx`; `src/app/(app)/maps/page.tsx`; `src/app/(app)/projects/[projectId]/page.tsx`; `src/app/(app)/meetings/page.tsx`; `src/components/shell/AppShell.tsx` (drop the 회의 nav item, D8)
- Test: `tests/e2e/one-list.spec.ts`; update any e2e that clicks the 회의 nav item or visits `/meetings` expecting the old page (grep `"/meetings"` and `name: "회의"` in `tests/e2e`).

**Interfaces:**
- Consumes: `withMeetings`, `MeetingBadge`, `MeetingOnlyRow` (Task 1).
- Produces: `MeetingBadge({ m }: { m: { id: string; status: MeetingStatus } })` — a link to `/meetings/{id}` showing 🎙 + `StatusBadge`; `data-testid="meeting-badge"`. `MeetingOnlyRows({ rows, view })` rendering meeting-only rows for the `cards` / `table` / list styles, each a link to `/meetings/{id}`, `data-testid="meeting-only-row"`. `MapListView` gains prop `meetingOnly?: MeetingOnlyRow[]` (calendar view ignores it).

- [ ] **Step 1: Write failing e2e** `tests/e2e/one-list.spec.ts` (desktop only), seeding through the API like `tests/e2e/meetings*.spec.ts` do (upload or create a meeting, wait/force a map as those specs do; if no helper exists, insert via the e2e DB helper the meeting specs use):
  - `"a meeting's map shows once with 🎙 on /maps, the dashboard and the project page"` → exactly one `map-row`/card with the title, containing `meeting-badge` whose `href` is `/meetings/{id}`.
  - `"clicking a recording meeting's row opens the meeting"` → href of the row is `/meetings/{id}` when status is `recording`.
  - `"/meetings?project=X redirects to /maps?project=X"`.
  - `"the sidebar has no 회의 item"`.
- [ ] **Step 2: Build + run** the spec — expect FAIL.
- [ ] **Step 3: Implement.**
  - Pages call `withMeetings` after `listMaps` (dashboard: on `myMaps`, then apply its project filter and the favorites-first order; meeting-only rows merge into the recent list by `updatedAt`, still capped at 30 total).
  - `MapRow` / `MapCards` / `MapTable`: show `MeetingBadge` when `m.meeting`; link target per D3.
  - Move `PendingUploads` (meetings with status `uploading`/`queued`/`transcribing` the user created — reuse the current `/meetings` page's selection) to the top of `/maps` and the project page.
  - `/meetings/page.tsx` becomes a redirect (`redirect()` from `next/navigation`) to `/maps` keeping `project`.
  - Project page: remove the 회의 tab link.
- [ ] **Step 4: Run** the new spec and `tests/e2e/schedule.spec.ts tests/e2e/shell.spec.ts` plus any meeting e2e you edited — PASS. tsc + eslint.
- [ ] **Step 5: Commit** `feat(lists): meetings appear as 🎙 rows in the map list; /meetings redirects`.

### Task 3: 「새로 만들기」

**Files:**
- Create: `src/components/maps/NewItemMenu.tsx`
- Modify: `src/components/maps/NewMapDialog.tsx` (allow opening from outside: export a controlled variant or accept `trigger` prop — pick whichever touches less), `src/components/meetings/NewMeetingForm.tsx` + `src/app/(app)/meetings/new/page.tsx` (read `?source=live|upload`; when given, show only that start button), callers: dashboard, `/maps`, project page.
- Test: `tests/e2e/one-list.spec.ts` (append)

**Interfaces:**
- Produces: `NewItemMenu({ projects, lockedProjectId?, defaultProjectId?, meeting }: { …NewMapDialog props; meeting: { enabled: boolean; offReason: string | null } })`. Menu items: 「빈 맵」 (opens the map dialog), 「녹음으로 시작」 → `/meetings/new?source=live[&project=…]`, 「파일 올리기」 → `/meetings/new?source=upload[&project=…]`. When `!meeting.enabled` the two meeting items are hidden; when `offReason` they are disabled with that text shown (same copy as `featureOffMessage`).

- [ ] **Step 1: Failing e2e:** `"새로 만들기 offers 빈 맵, 녹음으로 시작, 파일 올리기"` (menu opens, three items, 빈 맵 opens the dialog); `"a user without the meeting bundle sees the two meeting items disabled with the reason"` (use a fresh user whose `feat_meeting` is false — see `tests/e2e` permission specs for how they create one).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement**; replace the 「새 맵」 buttons on dashboard (next to 새 프로젝트), `/maps` header, project page header with `NewItemMenu`. Keyboard: menu opens on Enter/Space, Esc closes, focus returns to the button.
- [ ] **Step 4: Run** — PASS; tsc + eslint.
- [ ] **Step 5: Commit** `feat(create): one 새로 만들기 for maps, recordings and uploads`.

### Task 4: Home = calendar (with the schedule table)

**Files:**
- Modify: `src/app/(app)/page.tsx`, `src/components/dashboard/ProjectFilter.tsx` (move to the page header; it now filters the whole home), `src/app/(app)/schedule/page.tsx` (becomes a redirect), `src/app/(app)/projects/[projectId]/page.tsx` (일정 tab → `/?project={id}&view=table`), `src/components/shell/AppShell.tsx` (drop 일정 item, D8)
- Reuse: `ScheduleTable` and the schedule page's data loading as they are.
- Test: `tests/e2e/schedule.spec.ts` (update), `tests/e2e/one-list.spec.ts`

**Interfaces:**
- Home query params: `project`, `view` (`calendar` default | `table`), `month`, `maps` (`0` hides map activity in the calendar), `q`. Every link on the home keeps the others (extend the existing `monthHref` into one `homeHref(patch)` helper in the page).

- [ ] **Step 1: Update/add failing e2e:** existing schedule tests that `goto("/schedule…")` now expect to land on `/` with the table/calendar; new `"/schedule?view=calendar&project=X&month=2026-11&maps=0 keeps every choice on home"`; `"home 표 view adds an item with + 일정 and shows it"`; `"the project picker filters the calendar and the recent maps together"`; keep the 1440×900 no-page-scroll check for both views (the table scrolls inside its panel).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Left column: project strip, then a panel with 「달력 | 표」 switch and 「+ 일정」 (the table's existing create control) over either `ScheduleCalendar` (fill) or `ScheduleTable`. `getCalendarEntries` gets `includeMapActivity: maps !== "0"` and the project filter. `/schedule` → `redirect("/?" + same params)`.
- [ ] **Step 4: Run** schedule + one-list + shell specs — PASS (all three viewports for schedule.spec); tsc + eslint.
- [ ] **Step 5: Commit** `feat(home): calendar and schedule table live on home; /schedule redirects`.

### Task 5: Sidebar = 홈 + projects; profile menu

**Files:**
- Create: `src/components/shell/ProfileMenu.tsx`
- Modify: `src/components/shell/AppShell.tsx`
- Test: `tests/e2e/shell.spec.ts`

**Interfaces:**
- Sidebar items: 「홈」 (`/`), then 「내 프로젝트」 list as today, then link 「프로젝트 모두 보기」 (`/projects`). Removed from sidebar: 맵, 휴지통, 관리자, 내 설정 (and 회의/일정 already gone).
- `ProfileMenu({ user, isAdmin })`: the header avatar button opens a menu with 내 설정 (`/settings`), 휴지통 (`/trash`), 관리자 (`/admin/users`, admins only), 로그아웃 (existing logout action). Same in the mobile drawer.

- [ ] **Step 1: Failing e2e:** `"sidebar shows only 홈 and projects"` (nav links exactly: 홈, 개인, the user's teams, 프로젝트 모두 보기); `"profile menu reaches settings, trash and logout"`; `"admins also see 관리자 in the profile menu"`; mobile drawer variant at tablet-portrait.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement**; reuse the existing popover pattern (see `CreditChip` popover) for open/close, Esc, outside click, focus return.
- [ ] **Step 4: Run** shell.spec on all viewports + a full e2e run (`npx playwright test -c playwright.nobuild.config.ts`) since nav changes touch many specs; fix specs that navigated via removed items to use direct URLs or the profile menu. tsc + eslint.
- [ ] **Step 5: Commit** `feat(shell): sidebar is 홈 plus projects; settings, trash, admin and logout in the profile menu`.

### Task 6: Delete and restore carry the meeting (D4)

**Files:**
- Modify: `src/server/services/maps.ts` (`softDeleteMap`, `restoreMap`, `purgeMap`), `src/server/meetings/service.ts` (`deleteMeeting`), `src/components/maps/TrashList.tsx` (🎙 on trashed meeting maps, optional label 「회의 포함」)
- Test: `tests/services/maps.test.ts`, `tests/services/meeting-*.test.ts` (whichever holds deleteMeeting tests)

**Interfaces / rules:**
- `softDeleteMap`: one `now`; if a non-deleted meeting has `mapId = mapId`:
  - its status is `recording` ⇒ throw `AppError("CONFLICT", "녹음 중인 회의의 맵은 지울 수 없어요")` before changing anything;
  - the user has meeting manage rights (same rule as `requireManage`) ⇒ set that meeting's `deletedAt = now` (no file removal);
  - else leave the meeting (it becomes a meeting-only row).
- `restoreMap`: read the map's `deletedAt` first; clear it; set `deletedAt = null` on meetings with `mapId = mapId` and `deletedAt` equal to that value.
- `purgeMap`: before deleting the map, collect meetings with `mapId = mapId` and `deletedAt` not null; after the delete, `removeMeetingFiles(id)` for each (same best-effort `.catch` as `deleteMeeting`).
- `deleteMeeting` (meeting screen): if the meeting has a non-deleted map the user may delete ⇒ call `softDeleteMap` (reversible, both go to trash); else the current behaviour.

- [ ] **Step 1: Failing tests:** `"deleting a meeting map hides its meeting with the same deletedAt"`; `"restoring brings back only the meeting hidden with it"` (a second meeting deleted earlier on its own stays deleted); `"a recording meeting's map cannot be deleted"` (map stays, meeting stays); `"without meeting manage rights only the map goes"`; `"purging removes the hidden meeting's files"` (spy/mock `removeMeetingFiles`); `"deleting from the meeting screen sends the map to trash"`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** per the rules above.
- [ ] **Step 4: Run** maps + meeting service tests, then the trash and meeting e2e specs — PASS. tsc + eslint.
- [ ] **Step 5: Commit** `feat(trash): a meeting's map and the meeting go to trash and come back together`.
