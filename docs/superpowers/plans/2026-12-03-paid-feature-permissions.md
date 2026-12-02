# Paid Feature Permissions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use `- [ ]`.

**Goal:** Per-account on/off switches for three paid bundles (ai, search, meeting); the master account (hoons) always has all.

**Architecture:** Three boolean columns on `user`; master id in `app_setting` `auth.masterUserId` (seeded by migration from username `hoons`). One server helper `hasFeature(db, userId, bundle)` used by `runAiCall` (bills to the billed user) and by the meeting STT entry points (meeting creator). Admin API + admin users page toggle the switches; the client learns its own bundles and hides buttons.

**Tech Stack:** Next.js, TypeScript, Drizzle/Postgres (PGlite tests), vitest, Playwright e2e.

**Spec:** `docs/superpowers/specs/2026-12-03-paid-feature-permissions-design.md`

## Global Constraints
- Bundles exactly: `ai` = expand, summarize, organize, reduce, document; `search` = an expand that runs a web search (AiFeature/model feature `search`); `meeting` = meeting_interim, meeting_final, meeting_terms, meeting_complete + meeting STT entry points.
- New and existing accounts start with all three OFF (column default false; the migration does not turn any on).
- Master = `app_setting` key `auth.masterUserId`; no API can write it. Master's bundles are always on regardless of columns.
- Any admin may toggle any non-master user's switches (including their own). Master's switches cannot be changed (API refuses).
- Other admins cannot ban or reset the password of the master (`AppError("FORBIDDEN", ...)`).
- Meeting gate uses the meeting CREATOR's `meeting` bundle (the billed user), never the attendee's own.
- Refusal: `AppError("FEATURE_OFF", <Korean message>)` before any model call and before `checkAndRecordUsage` (no quota consumed). HTTP status 403. Messages: ai `AI 기능 권한이 없어요. 관리자에게 요청하세요`, search `웹 검색 권한이 없어요. 관리자에게 요청하세요`, meeting `회의 기능 권한이 없어요. 관리자에게 요청하세요`.
- A search expand with `search` off is refused (no silent fallback to plain expand).
- The meeting AI system user (MEETING_AI_USER_ID) is never listed or toggled.
- Monthly AI limit unchanged and still applies.
- Migration number: next after 0014 (0015_feature_permissions). UI copy in Korean.

## Review Focus
1. A search-expand by a user with `ai` on but `search` off → refused, quota not consumed.
2. An attendee with `meeting` off in a meeting whose creator has `meeting` on → materials upload, reorganize, review actions work; the creator with `meeting` off → AI stages fail with FEATURE_OFF and the meeting ends in its normal failed/done path (no stuck status).
3. Master row: toggle API refuses, ban/reset by another admin refused, but master still can use everything with all columns false.
4. Unknown/absent master setting (tests, fresh installs) → nobody is master; nothing crashes.
5. Client: a user with bundles off sees no AI/search/meeting-create buttons (or disabled with the message), and a direct API call is still refused server-side.

---

### Task 1: Server — columns, master, gate, admin API

**Files:**
- Modify: `src/server/db/schema.ts` (user: `featAi`/`feat_ai`, `featSearch`/`feat_search`, `featMeeting`/`feat_meeting`, boolean default false not null)
- Create: `drizzle/0015_feature_permissions.sql` (+ drizzle meta/journal as the repo does it) — add columns; `insert into app_setting (key, value) select 'auth.masterUserId', to_jsonb(id) from "user" where username = 'hoons' on conflict (key) do nothing;`
- Create: `src/server/authz/features.ts`
- Modify: `src/server/ai/service.ts` (`runAiCall`, and `runAi`/expand search path so a web-search expand checks `search`)
- Modify: meeting STT entry points: `src/app/api/meetings/route.ts` (create: creator's own `meeting`), `src/server/meetings/audio-socket.ts` (connect), `src/server/meetings/upload.ts`, `src/app/api/meetings/[id]/transcribe/route.ts` — creator's `meeting`
- Modify: `src/server/services/accounts.ts` (`listUsers` returns `features` + `isMaster`; `setBanned`/`resetPassword` refuse master target unless actor is master; new `setFeatures`)
- Create: `src/app/api/admin/users/[id]/features/route.ts` (PUT body `{ ai?: boolean, search?: boolean, meeting?: boolean }`, requireAdmin)
- Expose own bundles to the client: add to whatever endpoint/session helper the app shell already uses for the current user (implementer picks; Task 2 consumes it) — shape `features: { ai: boolean; search: boolean; meeting: boolean }`, `isMaster: boolean`.
- Map `FEATURE_OFF` → 403 in the error-response mapping.
- Tests under `tests/` following existing patterns.

**Interfaces (produces):**
- `type FeatureBundle = "ai" | "search" | "meeting"`
- `getMasterUserId(db): Promise<string | null>`
- `getFeatures(db, userId): Promise<{ ai: boolean; search: boolean; meeting: boolean; isMaster: boolean }>` (master → all true)
- `requireFeature(db, userId, bundle): Promise<void>` throws FEATURE_OFF
- `bundleFor(feature: AiFeature | BranchFeature): FeatureBundle`
- `setFeatures(db, actorId, userId, patch)`

- [ ] Tests first: features helper (master all-true, no master setting, columns), runAiCall refusal before usage recorded (usage count unchanged), search-expand with search off refused, meeting AI with creator off refused / attendee off but creator on allowed, create meeting refused when own meeting off, admin features PUT (admin ok, non-admin 403, master target refused, meeting-ai user 404), ban/reset of master by another admin refused, listUsers shape.
- [ ] Run → fail. Implement. Run full `npx vitest run`, `npx tsc --noEmit`, `npx eslint src tests --quiet` (3 known pre-existing errors only).
- [ ] Existing tests that exercise AI/meetings must keep passing: give their fixture users the needed bundles (or make them master) — do not weaken the gate to pass old tests.
- [ ] Commit.

### Task 2: UI — admin switches and hidden buttons

**Files:**
- Modify: `src/app/(app)/admin/users/page.tsx` — per active user row three switches (AI 기능 / 웹 검색 / 회의), saving via the Task 1 PUT; master row shows 「마스터」 badge and locked-on switches; ban/reset buttons hidden on the master row for non-master admins.
- Modify: client places that start paid actions so a user without the bundle doesn't see them as usable: map editor AI menu (expand/summarize/organize/reduce/document), the web-search option in expand, meeting creation entry points (meetings list «새 회의», new meeting page, map editor record button if any). Show disabled + title/notice `… 권한이 없어요. 관리자에게 요청하세요`, or hide — keep it consistent per surface. In a meeting created by someone else, the in-meeting actions follow the server (creator's bundle); the client does not hide them based on the attendee's own bundle.
- Tests: component/unit where the repo has them; e2e for the admin toggle and a hidden AI button if the e2e harness supports it cheaply.

- [ ] Implement, run vitest/tsc/eslint and relevant e2e (`npx playwright test` specs the change touches). Commit.
