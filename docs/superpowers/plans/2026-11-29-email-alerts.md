# 이메일 알림 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Users who set a contact email get mail for invites, a morning digest of today's schedule, finished meeting reports, and (admins) new sign-up requests — sent through one SMTP account from a durable outbox. The whole feature is off until SMTP is configured.

**Architecture:** `mail_outbox` + `mail_pref` tables (migration 0009). `src/server/mail/` holds: `config.ts` (env → transport or null), `compose.ts` (pure: subject/text/html builders, escaping, header-safe subject), `outbox.ts` (enqueue with dedupe, claim/send/retry/purge), `digest.ts` (08:00 KST digest scheduling), `worker.ts` (30 s loop started from server.ts). Enqueue calls are added at the existing event points. Settings page gets a 「메일 알림」 section; admin page shows mail status.

**Tech Stack:** nodemailer (new dependency, pin exact version), Drizzle/Postgres, Vitest (nodemailer `jsonTransport`/stub transport in tests — no network), Playwright.

**Spec:** docs/superpowers/specs/2026-11-29-later-features-design.md (part B + 「패이블 검토 반영」 B).

## Global Constraints

- Env: `SMTP_HOST`, `SMTP_PORT` (default 587), `SMTP_SECURE` (`1` = implicit TLS), `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`. Mail is ON only when `SMTP_HOST` and `MAIL_FROM` are set. When off: nothing is enqueued, the worker does not start, the settings section says 「메일 기능이 아직 꺼져 있어요 (관리자가 메일 서버를 설정하면 켜져요)」, admin page shows 「메일 꺼짐」. Never log `SMTP_PASS`.
- Recipient = `user.contactEmail`, validated on save and at send (`^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$`, ≤ 254 chars).
- Kinds (`mail_pref` booleans, default true, one row per user created lazily): `invite`, `digest`, `meeting_report`, `signup` (admins only).
- Content: titles and links only. Never note/memo text, node text, report body or transcript. User-supplied strings HTML-escaped in html, CR/LF/other C0 removed from the Subject; subject ≤ 120 chars. Subject prefix `[STVISION 마인드맵] `. Links use `APP_URL` (if unset, do not enqueue and log once).
- Events:
  1. `inviteToProject` / `inviteToMap` success → `invite` to the invitee: 「<초대한 사람>님이 <프로젝트|맵 이름>에 초대했어요」 + link (`/projects/<id>` or `/maps/<id>`). dedupe `invite:<kind>:<targetId>:<userId>:<YYYY-MM-DD>`.
  2. Digest: each day at 08:00 Asia/Seoul, per user with `digest` on: schedule items in projects where they have a `project_member` row (admins get nothing extra), not done, where `startDate = today` or `endDate = today`. None → no mail. One mail listing `[프로젝트] 제목 (시작–끝)` + link `/schedule`. dedupe `digest:<userId>:<date>`. Catch-up: when the worker starts or ticks after 08:00 and before 12:00 KST and today's digest has not been generated (`app_setting` key `mail.digest.lastDate`), generate it; after 12:00 skip that day (still set lastDate).
  3. Meeting final report saved successfully → `meeting_report` to `meeting.createdBy`: 「회의 「<제목>」 보고서가 완성됐어요」 + link `/meetings/<id>`. dedupe `report:<meetingId>:<finalRun>` (or report id). Only when meetings are enabled (the event cannot happen otherwise).
  4. `signUp` creates a pending user → `signup` to each active non-banned admin with an address: 「새 가입 신청: <닉네임> (<아이디>)」 + link `/admin`. Limit 10 per admin per hour (count outbox rows of kind signup for that admin in the last hour; over → skip).
- Outbox: `mail_outbox(id, kind, user_id → user cascade, to_addr, subject, text, html, dedupe_key unique, status 'pending'|'sent'|'dead', attempts int, next_at timestamptz, last_error text, created_at, sent_at)`. Enqueue = insert … on conflict (dedupe_key) do nothing.
- Worker every 30 s: claim up to 20 due pending rows with `FOR UPDATE SKIP LOCKED`; before sending re-check: user active, not banned, current contactEmail equals `to_addr`, pref still on, and for invite/digest still a member of the target project/map (else mark dead with reason). Send; failure → attempts+1, retry after 1, 5, 30 min; 4th failure → `dead`. Purge sent/dead rows older than 30 days once per hour. One worker per process; stop cleanly on shutdown (server.ts shutdown path).
- 「시험 메일 보내기」 button: sends immediately (not via outbox) to the caller's address; 1 per user per 10 min (in-memory limiter); errors shown as 「보내지 못했어요: <짧은 이유>」 without server internals.
- Settings 「메일 알림」 section: 4 checkboxes (signup only for admins), labels 「초대받았을 때」, 「오늘 일정 아침 알림 (오전 8시)」, 「회의 보고서가 완성됐을 때」, 「새 가입 신청 (관리자)」; hint when no contact email: 「계정 정보에 연락용 이메일을 넣으면 받을 수 있어요」.
- Migration 0009, additive only.

## Review Focus

1. Mail disabled (no env) → no rows enqueued anywhere, no worker, settings/admin pages still render.
2. A user removed from a project after enqueue but before send gets nothing (re-check).
3. Subject injection: a map named `a\r\nBcc: x@y` yields a single-line subject.
4. Server down at 08:00, started at 09:30 → digest sent once; started at 13:00 → none that day; restart at 09:40 again → no duplicate.
5. Changing contactEmail after enqueue → old address never receives the pending mail.

---

### Task 1: Email alerts

**Files:** `package.json`/`package-lock.json` (nodemailer + @types/nodemailer), `src/server/db/schema.ts`, `drizzle/0009_mail.sql`, `src/server/mail/{config,compose,outbox,digest,worker}.ts`, hooks in `src/server/services/invites.ts`, `src/server/services/accounts.ts` (signUp), the meeting final-report save point in `src/server/meetings/`, `server.ts` (start/stop worker), `src/app/api/account/mail-prefs/route.ts` (GET/PUT), `src/app/api/account/test-mail/route.ts` (POST), settings section `src/app/(app)/settings/MailSection.tsx`, admin status line, `docs/RUNBOOK.md` §13 env list (+ how to set the SMTP vars in `.env.prod`).
**Tests:** `tests/unit/mail-compose.test.ts`, `tests/services/mail-outbox.test.ts`, `tests/services/mail-digest.test.ts`, `tests/e2e/mail-settings.spec.ts` (settings section renders in the off state; prefs toggle persists when an env flag forces "on" with a stub transport — or skip the on-state e2e if the e2e server cannot be given a stub; service tests must cover the on state).

**Interfaces (produces):** `mailEnabled(): boolean`; `enqueueMail(db, { kind, userId, dedupeKey, subject, text, html }): Promise<void>` (no-op when disabled or user has no valid address / pref off); `runOutboxOnce(db, transport, now): Promise<{ sent; retried; dead }>`; `runDigestIfDue(db, now): Promise<number>`; `startMailWorker(db): { stop(): Promise<void> } | null`.

- [ ] Step 1: compose unit tests (escaping, subject sanitising/truncation, link building) → FAIL; implement → PASS.
- [ ] Step 2: outbox service tests (dedupe, claim/skip-locked, re-check rules from Review Focus 2 and 5, retry schedule 1/5/30 min then dead, purge 30 days, disabled = no-op) → FAIL; schema + migration 0009 + outbox → PASS.
- [ ] Step 3: digest tests (scope, done excluded, start-or-end today, none → no mail, catch-up window 08:00–12:00, no duplicate on restart) → FAIL; implement → PASS.
- [ ] Step 4: event hooks (invite, signup with per-admin hourly cap, meeting report) with service tests.
- [ ] Step 5: worker wired into server.ts start and graceful shutdown; prefs + test-mail routes; settings section; admin status; RUNBOOK.
- [ ] Step 6: `npx vitest run` (all), `npx tsc --noEmit`; pre-build `.next-e2e`, then e2e `mail-settings`, `admin`, `auth`, `schedule`, `security` specs at `--workers=4`.
- [ ] Step 7: commit `feat(mail): email alerts via SMTP outbox (off until configured)`.
