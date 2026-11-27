# 마인드맵 서비스 1단계(MVP) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 계정·프로젝트·권한·실시간 마인드맵 편집·맵 목록·일정·AI 정리·내보내기를 갖춘, 실제로 써볼 수 있는 1단계 웹 서비스를 만든다.

**Architecture:** 포트 하나(9094)의 Node 커스텀 서버가 Next.js(App Router)와 Hocuspocus(Yjs 실시간 편집, `/collab` WebSocket)를 함께 띄운다. 비즈니스 로직은 `src/server/services/*`의 순수 함수(첫 인자 `db`)로 두고, 라우트 핸들러·서버 컴포넌트는 얇게 유지한다. 맵 내용은 Yjs 문서(노드 트리, 좌표 없음)이며 화면 좌표는 클라이언트에서 자동 배치로 계산한다.

**Tech Stack:** Node 24, TypeScript, Next.js(최신 안정판, App Router), React, Tailwind CSS, shadcn/ui, Framer Motion, React Flow(`@xyflow/react`), d3-hierarchy, Yjs, Hocuspocus(server/provider), PostgreSQL + Drizzle ORM, Better Auth(username·admin 플러그인), `@anthropic-ai/sdk`, zod, Vitest + PGlite(테스트용 내장 Postgres), Playwright.

**Spec:** `E:\cCode\stvisionmindmap\docs\superpowers\specs\2026-11-27-mindmap-service-design.md` (Task 1에서 저장소 `docs/spec.md`로 복사)

## Global Constraints

- 저장소 위치: `E:\webServer\StvisionMindmap` (아래 모든 경로는 이 폴더 기준). git 저장소로 초기화한다.
- 포트: **9094** 하나 (9090~9093은 기존 서버가 사용 중). 실시간 편집은 같은 포트의 `/collab` 경로.
- DB: 기존 내부 PC의 PostgreSQL. 연결은 `.env`의 `DATABASE_URL` (이 서비스 전용 DB·계정). 사용자가 `.env`를 직접 채운다 — 비밀번호를 대화나 커밋에 넣지 않는다.
- 테스트는 운영 DB·운영 포트를 절대 쓰지 않는다:
  - Vitest(서비스·단위): PGlite (프로세스 안 Postgres).
  - Playwright(e2e): `embedded-postgres`로 이 PC에 임시 Postgres를 **포트 54329**에 띄우고(`tests/e2e/global-setup.ts`), 테스트 서버는 **포트 9194**, `.env.e2e`(`DATABASE_URL=postgres://...@localhost:54329/mindmap_e2e`, `AI_FAKE=1`)로 실행. `reuseExistingServer: false`. 시드: 관리자 `e2e_admin`, 사용자 `e2e_alice`·`e2e_bob`(모두 active, 비밀번호는 시드 파일 상수).
- 런타임 공유: `server.ts`(tsx로 실행)와 Next가 번들한 라우트는 같은 모듈을 **따로** 불러올 수 있다. 그래서 실시간 서버 인스턴스와 이벤트 버스는 `globalThis` 저장소(`src/server/runtime.ts`의 `getRuntime()`)로만 주고받는다. DB 연결도 `getRuntime().db`로 하나만 쓴다.
- 계정: 아이디 + 비밀번호 + 닉네임 필수, 이메일·전화번호 선택. Better Auth가 이메일을 요구하므로 내부용 `"<username>@users.mindmap.local"`을 넣고, 사용자가 입력한 이메일은 `contactEmail`에 따로 둔다.
- 비밀번호 최소 8자.
- 날짜 기준 시간대: **Asia/Seoul**. 달력의 "작성일·수정일"은 KST 날짜.
- UI 문구는 한국어.
- AI 모델: `claude-opus-5-5` (서버 측 `fallbacks: "default"` + 베타 `server-side-fallback-2026-07-01`). API 키는 `.env`의 `ANTHROPIC_API_KEY`. 월 AI 요청 한도 기본 300회/사용자(관리자 변경 가능).
- 기기: PC와 10인치 태블릿(가로 1280×800, 세로 800×1280, 터치)에서 모든 기능. 휴대폰은 보기 위주.
- 관리자는 모든 프로젝트·맵을 볼 수 있다 (숨김 제약 없음).
- 각 태스크 끝에 커밋. 커밋 메시지 끝에 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- 라이브러리 API는 구현 전에 `npx ctx7@latest`로 최신 문서를 확인한다 (사용자 전역 규칙).

## Review Focus

1. **한글 입력(IME) 조합 중 Enter/Tab** — 노드 이름을 한글로 입력하다 Enter를 누르면 조합만 끝나야 하고 형제 노드가 생기면 안 된다. → Task 11에 `isComposing` 테스트.
2. **두 사람이 동시에: 한 명은 가지를 지우고 다른 한 명은 그 아래에 노드 추가** — 양쪽 문서가 같은 결과로 수렴하고, 부모 없는 노드는 화면에서 빠지되 앱이 죽지 않는다. → Task 7에 두 Y.Doc 동기화 테스트.
3. **보기 권한 사용자가 WebSocket으로 직접 수정 시도** — 서버가 읽기 전용으로 연결해 변경이 저장되지 않는다. → Task 9 테스트.
4. **편집 중인 사용자가 정지되거나, 내보내지거나, 보기로 강등됨** — 열려 있던 실시간 연결이 끊기고, 다시 연결하면 새 권한(거부 또는 읽기 전용)이 적용된다. → Task 9 테스트 + Task 11 e2e(실제 서버 경유).
5. **한국 아침 시간의 수정 기록** — KST 2026-11-27 08:30(= UTC 11-26 23:30)에 수정하면 달력의 11월 27일에 표시된다. → Task 8 테스트.

---

## File Structure

```
StvisionMindmap/
  server.ts                         # 커스텀 서버: Next + Hocuspocus(/collab), PORT=9094
  drizzle.config.ts
  .env.example                      # DATABASE_URL, BETTER_AUTH_SECRET, ANTHROPIC_API_KEY, PORT, APP_URL
  docs/spec.md                      # 설계 문서 사본
  docs/RUNBOOK.md                   # 실행·배포·관리자 생성 방법 (Task 17)
  scripts/create-admin.ts           # 최초 마스터 관리자 생성
  src/
    server/
      db/client.ts                  # createDb()
      db/schema.ts                  # 모든 테이블
      errors.ts                     # AppError, AppErrorCode
      time.ts                       # toKstDay()
      auth/auth.ts                  # createAuth(db)
      auth/session.ts               # getSessionUser(), requireUser(), requireAdmin()
      authz/permissions.ts          # resolveMapAccess(), can()
      services/accounts.ts          # 가입·승인·비번 재설정·정지
      services/projects.ts          # 프로젝트·공동 소유·이전·휴지통
      services/invites.ts           # 프로젝트/맵 초대, 가입 초대 링크, 사용자 검색
      services/maps.ts              # 맵 CRUD·목록·폴더·태그·즐겨찾기·검색·활동 기록
      services/versions.ts          # 버전 저장·복원
      services/comments.ts
      services/schedule.ts          # 일정·관리표·달력 항목
      services/settings.ts          # 앱 설정(AI 한도 등)
      collab/server.ts              # createCollabServer()
      collab/auth.ts                # authenticateCollab()
      ai/client.ts                  # AiClient 인터페이스 + Anthropic 구현
      ai/branch.ts                  # 가지 확장·정리·요약·문서화
      ai/usage.ts                   # 월 사용량 확인·기록
    lib/mindmap/
      doc.ts                        # Yjs 트리 조작
      outline.ts                    # Markdown 개요 ↔ 트리
      templates.ts                  # 템플릿 6종
      layout.ts                     # 자동 배치
      keyboard.ts                   # 키보드 단축키 해석 (IME 안전)
    app/                            # Next App Router 화면·API
      (auth)/login, (auth)/signup, (auth)/change-password
      (app)/page.tsx                # 대시보드
      (app)/projects/[projectId]/...
      (app)/maps/[mapId]/page.tsx   # 에디터
      (app)/schedule/page.tsx
      (app)/admin/...
      api/...
    components/
      ui/                           # shadcn
      shell/                        # 앱 셸, 테마 전환
      mindmap/                      # 에디터 구성요소
      maps/                         # 목록 보기 3종
      schedule/
  tests/
    helpers/testDb.ts               # createTestDb()
    helpers/fixtures.ts             # createUser(), createProjectFor() 등
    unit/... , services/... , e2e/...
```

---

### Task 1: 프로젝트 골격과 단일 포트 서버

**Files:**
- Create: `package.json`, `tsconfig.json`, `next.config.ts`, `server.ts`, `src/server/runtime.ts`, `.env.example`, `.env.e2e`, `.gitignore`, `vitest.config.ts`, `playwright.config.ts`, `tests/e2e/global-setup.ts`, `tests/e2e/global-teardown.ts`, `src/app/layout.tsx`, `src/app/api/health/route.ts`, `docs/spec.md`, `docs/plan.md`
- Test: `tests/e2e/health.spec.ts`, `tests/unit/runtime.test.ts`

**Interfaces:**
- Produces:
  - `npm run dev` / `npm run build` / `npm start` (PORT 기본 9094), `npm test`(Vitest), `npm run e2e`(Playwright, 서버 9194 + 임시 DB 54329).
  - `server.ts`는 HTTP `upgrade` 이벤트에서 경로가 `/collab`이면 `getRuntime().collab.handleUpgrade(req, socket, head)`로 넘기고, 그 외는 Next의 upgrade 핸들러로 넘긴다 (Task 9 전까지는 `/collab`을 닫는다).
  - `src/server/runtime.ts`: `getRuntime(): Runtime` — `globalThis.__mindmapRuntime`에 한 번만 만든다. `Runtime = { db: DB; events: EventEmitter; collab: CollabHandle | null }` (`db`는 Task 2, `collab`은 Task 9에서 채운다). 라우트·서버 어디서든 이 함수로만 접근한다.
  - `tests/e2e/global-setup.ts`: `embedded-postgres`로 54329에 DB 생성 → 마이그레이션 → 시드 (Task 2 이후 동작). `global-teardown.ts`: 정지·삭제.
- Playwright 프로젝트 3개: `desktop`(1440×900), `tablet-landscape`(1280×800, `hasTouch: true`), `tablet-portrait`(800×1280, `hasTouch: true`). `webServer`: `PORT=9194`, `.env.e2e` 사용, `reuseExistingServer: false`.

- [ ] **Step 1:** `E:\webServer\StvisionMindmap` 생성, `git init`, 설계 문서를 `docs/spec.md`로, 이 계획을 `docs/plan.md`로 복사 (이후 체크박스는 `docs/plan.md`에서 관리). `create-next-app`(TypeScript, Tailwind, App Router, `src/`)으로 생성하고 shadcn/ui 초기화.
- [ ] **Step 2: 실패하는 테스트 작성** — `tests/e2e/health.spec.ts`: `GET /api/health` → 상태 200, 본문 `{ ok: true }`. `tests/unit/runtime.test.ts › getRuntime returns same object across module re-imports` (`vi.resetModules()` 후 다시 import해도 같은 객체).
- [ ] **Step 3:** `npm test` / `npm run e2e -- health` → FAIL.
- [ ] **Step 4:** `src/app/api/health/route.ts`, `src/server/runtime.ts`, `server.ts` 구현. Next 커스텀 서버 + `upgrade` 분기 (Next 문서 "custom server"를 ctx7로 확인).
- [ ] **Step 5:** 두 명령 → PASS (e2e 서버가 9194에서 뜨는지 확인).
- [ ] **Step 6:** 커밋 `chore: scaffold Next.js app with single-port custom server`

---

### Task 2: DB 스키마와 테스트 DB

**Files:**
- Create: `drizzle.config.ts`, `src/server/db/client.ts`, `src/server/db/schema.ts`, `src/server/errors.ts`, `src/server/time.ts`, `tests/helpers/testDb.ts`, `tests/helpers/fixtures.ts`, `drizzle/` (생성된 마이그레이션)
- Test: `tests/services/schema.test.ts`, `tests/unit/time.test.ts`

**Interfaces:**
- Produces:
  - `type DB` (Drizzle 인스턴스), `createDb(url = process.env.DATABASE_URL): DB`
  - `createTestDb(): Promise<DB>` — PGlite에 마이그레이션 적용
  - `class AppError extends Error { code: AppErrorCode }`; `AppErrorCode` = `'UNAUTHORIZED' | 'FORBIDDEN' | 'NOT_FOUND' | 'ACCOUNT_PENDING' | 'ACCOUNT_BANNED' | 'PASSWORD_CHANGE_REQUIRED' | 'USERNAME_TAKEN' | 'INVITE_INVALID' | 'PERSONAL_PROJECT' | 'LAST_OWNER' | 'ROOT_NODE' | 'CYCLE' | 'AI_LIMIT' | 'VALIDATION'`
  - `toKstDay(d: Date): string` → `'YYYY-MM-DD'`
  - 테이블 (Better Auth 기본 테이블 `user`·`session`·`account`·`verification`에 아래 필드 추가):
    - `user` 추가: `username`(unique), `displayUsername`, `role`('user'|'admin'), `banned`, `banReason`, `banExpires`, `status`('pending'|'active'), `mustChangePassword`(bool), `contactEmail`(null 가능), `phone`(null 가능), `theme`('default'|'kids')
    - `project`: `id`, `name`, `isPersonal`, `createdBy`, `createdAt`, `deletedAt`
    - `project_member`: `projectId`, `userId`, `role`('owner'|'editor'|'viewer'), PK(projectId,userId)
    - `folder`: `id`, `projectId`, `name`
    - `map`: `id`, `projectId`, `folderId`, `title`, `templateKey`, `tags`(text[]), `createdBy`, `createdAt`, `updatedAt`, `deletedAt`, `ydoc`(bytea)
    - `map_member`: `mapId`, `userId`, `role`('editor'|'viewer'), PK
    - `map_favorite`: `userId`, `mapId`, PK
    - `map_activity`: `mapId`, `userId`, `kind`('created'|'edited'), `day`(date, KST), unique(mapId,userId,kind,day)
    - `map_version`: `id`, `mapId`, `createdBy`, `createdAt`, `label`, `snapshot`(bytea)
    - `comment`: `id`, `mapId`, `nodeId`, `userId`, `body`, `createdAt`, `resolvedAt`
    - `schedule_item`: `id`, `projectId`, `title`, `startDate`, `endDate`, `assignee`(text), `status`('planned'|'in_progress'|'done'), `mapId`(null 가능), `memo`, `createdBy`, `createdAt`
    - `signup_invite`: `token`(PK), `createdBy`, `projectId`(null 가능), `role`, `expiresAt`, `usedBy`, `usedAt`
    - `ai_usage`: `userId`, `month`('YYYY-MM'), `count`, PK
    - `app_setting`: `key`(PK), `value`(jsonb)

- [ ] **Step 1: 실패하는 테스트 작성**
  - `schema.test.ts › creates all tables`: `createTestDb()` 후 `information_schema.tables`에 위 테이블 이름이 모두 있다.
  - `time.test.ts › toKstDay converts UTC late night to next KST day`: `toKstDay(new Date('2026-11-26T23:30:00Z')) === '2026-11-27'`, `toKstDay(new Date('2026-11-27T14:59:00Z')) === '2026-11-27'`, `toKstDay(new Date('2026-11-27T15:00:00Z')) === '2026-11-28'`.
- [ ] **Step 2:** `npm test` → FAIL.
- [ ] **Step 3:** 스키마·`createDb`·`createTestDb`·`toKstDay`(`Intl.DateTimeFormat` + `timeZone: 'Asia/Seoul'`) 구현, `drizzle-kit generate`로 마이그레이션 생성. `fixtures.ts`에 `createUser(db, {username, role?, status?})`, `createProjectFor(db, ownerId, name)` 추가.
- [ ] **Step 4:** `npm test` → PASS.
- [ ] **Step 5:** 커밋 `feat(db): schema, migrations and PGlite test db`

---

### Task 3: 인증 — 가입 신청·승인·로그인·비밀번호 변경

**Files:**
- Create: `src/server/auth/auth.ts`, `src/server/auth/session.ts`, `src/server/services/accounts.ts`, `src/app/api/auth/[...all]/route.ts`, `src/app/api/account/signup/route.ts`, `src/app/(auth)/login/page.tsx`, `src/app/(auth)/signup/page.tsx`, `src/app/(auth)/change-password/page.tsx`, `src/middleware.ts`, `scripts/create-admin.ts`
- Test: `tests/services/accounts.test.ts`, `tests/e2e/auth.spec.ts`

**Interfaces:**
- Consumes: `DB`, `AppError`, `signup_invite` (토큰 소비는 Task 6의 `consumeSignupInvite`를 쓰되, 이 태스크에서는 토큰 없는 가입만 다룬다).
- Produces:
  - `createAuth(db: DB)` — Better Auth, username + admin 플러그인, Drizzle 어댑터. `session.create.before` 훅에서 `status==='pending'` → `ACCOUNT_PENDING`, `banned` → `ACCOUNT_BANNED`로 거부.
  - `signUp(db, auth, input: { username: string; password: string; nickname: string; contactEmail?: string; phone?: string; inviteToken?: string }): Promise<{ userId: string; status: 'pending' | 'active' }>` — username 규칙: 영문 소문자·숫자·`_` 3~20자. 중복이면 `USERNAME_TAKEN`. 초대 토큰이 없으면 `pending`.
  - `getSessionUser(headers): Promise<SessionUser | null>`, `requireUser(headers): Promise<SessionUser>`(없으면 `UNAUTHORIZED`), `requireAdmin(headers)`(아니면 `FORBIDDEN`). `SessionUser = { id, username, nickname, role, mustChangePassword, theme }`.
  - `changeOwnPassword(db, auth, userId, current, next): Promise<void>` — 성공 시 `mustChangePassword=false`.
  - `middleware.ts`: 로그인 안 했으면 `/login`, `mustChangePassword`면 `/change-password`로 보낸다 (`/login`, `/signup`, `/api/auth`, `/api/account/signup`, `/api/health` 제외).
  - `npm run create-admin -- <username> <nickname>` — 비밀번호를 터미널에서 직접 입력받아(화면에 안 보이게) `role='admin'`, `status='active'` 계정 생성.

- [ ] **Step 1: 실패하는 테스트 작성** (`accounts.test.ts`)
  - `signup without invite is pending`: `signUp(...)` → `status === 'pending'`, 이 계정으로 username 로그인 시 `ACCOUNT_PENDING`.
  - `duplicate username rejected`: 같은 username 두 번 → `USERNAME_TAKEN`.
  - `invalid username rejected`: `'Ab'`, `'한글'` → `VALIDATION`.
  - `active user can sign in with username`: status를 active로 바꾼 뒤 로그인 성공, 세션 사용자 `username` 일치.
  - `changeOwnPassword clears mustChangePassword`.
- [ ] **Step 2:** `npm test -- accounts` → FAIL.
- [ ] **Step 3:** 위 인터페이스 구현 (Better Auth username·admin 플러그인 문서를 ctx7로 확인).
- [ ] **Step 4:** `npm test -- accounts` → PASS.
- [ ] **Step 5: e2e** `auth.spec.ts › signup shows waiting-for-approval message`: 가입 폼 제출 후 "관리자 승인 후 로그인할 수 있습니다" 문구 표시. `› unauthenticated visit redirects to /login`.
- [ ] **Step 6:** `npm run e2e -- auth` → PASS.
- [ ] **Step 7:** 커밋 `feat(auth): username signup with admin approval`

---

### Task 4: 관리자 기능

**Files:**
- Create: `src/server/services/settings.ts`, 관리자 함수는 `src/server/services/accounts.ts`에 추가, `src/app/(app)/admin/users/page.tsx`, `src/app/(app)/admin/settings/page.tsx`, `src/app/(app)/admin/projects/page.tsx`, `src/app/api/admin/**`
- Test: `tests/services/admin.test.ts`, `tests/e2e/admin.spec.ts`

**Interfaces:**
- Consumes: `createAuth`, `requireAdmin`, Task 5의 `reassignOwner`는 Task 5에서 추가(이 태스크의 프로젝트 화면은 목록·열기만).
- Produces:
  - `listUsers(db, { status?: 'pending'|'active'; query?: string }): Promise<UserRow[]>`
  - `approveUser(db, adminId, userId): Promise<void>` — `status='active'`, 이어서 Task 5의 `ensurePersonalProject` 호출 (Task 5 완료 후 연결; 이 태스크에서는 훅 자리만 `onUserActivated(db, userId)`로 둔다).
  - `resetPassword(db, auth, adminId, userId): Promise<{ tempPassword: string }>` — 12자 임시 비밀번호(혼동 문자 0/O/l/1 제외), `mustChangePassword=true`, 그 사용자의 기존 세션 모두 폐기.
  - `setBanned(db, auth, adminId, userId, banned: boolean, reason?: string): Promise<void>` — 정지 시 세션 폐기 + `onUserBanned(userId)` 이벤트 발행 (Task 9가 구독).
  - `getSetting<T>(db, key, fallback: T): Promise<T>`, `setSetting(db, key, value)`. 키: `'ai.monthlyLimit'`(기본 300).
  - `src/server/events.ts` (`getRuntime().events` 위의 얇은 함수들):
    - `emitUserBanned(userId)` / `onUserBanned(listener)`
    - `emitAccessChanged(change: { userId: string; projectId?: string; mapId?: string })` / `onAccessChanged(listener)` — 멤버 제거, 역할 변경, 맵 초대 제거, 맵·프로젝트 삭제 시 발행 (Task 5·6·8이 호출, Task 9가 구독). 프로젝트·맵 삭제는 영향받는 모든 멤버에 대해 발행.

- [ ] **Step 1: 실패하는 테스트 작성** (`admin.test.ts`)
  - `approveUser activates pending user`.
  - `resetPassword returns temp password that works and forces change`: 임시 비번으로 로그인 성공, 세션 사용자 `mustChangePassword === true`, 예전 비번은 실패.
  - `resetPassword revokes existing sessions`.
  - `setBanned blocks sign-in and emits event`: 정지 후 로그인 → `ACCOUNT_BANNED`, 리스너가 userId 받음.
  - `non-admin cannot call admin api`: 일반 사용자 세션으로 `/api/admin/users` → 403.
  - `ai.monthlyLimit defaults to 300`.
- [ ] **Step 2:** `npm test -- admin` → FAIL.
- [ ] **Step 3:** 구현.
- [ ] **Step 4:** `npm test -- admin` → PASS.
- [ ] **Step 5: e2e** `admin.spec.ts › admin approves a pending user and that user can log in`, `› admin resets password and user is forced to change it on login`.
- [ ] **Step 6:** `npm run e2e -- admin` → PASS.
- [ ] **Step 7:** 커밋 `feat(admin): approve, reset password, ban, settings`

---

### Task 5: 프로젝트 — 개인·공동 소유·소유권 넘기기·휴지통

**Files:**
- Create: `src/server/services/projects.ts`, `src/app/api/projects/**`
- Modify: `src/server/services/accounts.ts` (`onUserActivated` → `ensurePersonalProject` 연결), `src/app/(app)/admin/projects/page.tsx` (소유자 재지정)
- Test: `tests/services/projects.test.ts`

**Interfaces:**
- Produces:
  - `type ProjectRole = 'owner' | 'editor' | 'viewer'`
  - `ensurePersonalProject(db, userId): Promise<Project>` — 사용자당 하나, 이름 `"개인"`, `isPersonal=true`, 본인 owner.
  - `createProject(db, userId, { name }): Promise<Project>` — 생성자 owner.
  - `listProjectsForUser(db, userId): Promise<(Project & { myRole: ProjectRole })[]>` — 삭제되지 않은 것, 개인을 맨 앞에. 관리자는 `listAllProjects(db)`.
  - `getProjectRole(db, userId, projectId): Promise<ProjectRole | null>`
  - `setMemberRole(db, actorId, projectId, targetUserId, role: ProjectRole): Promise<void>` — actor는 owner여야 함. owner로 올리면 공동 소유. 마지막 owner를 owner 아닌 역할로 내리면 `LAST_OWNER`.
  - `transferOwnership(db, actorId, projectId, toUserId): Promise<void>` — 대상은 기존 멤버여야 함, 대상 owner, actor editor.
  - `removeMember(db, actorId, projectId, targetUserId)`, `leaveProject(db, userId, projectId)` — 마지막 owner면 `LAST_OWNER`.
  - 멤버 제거·역할 변경·나가기·프로젝트 삭제는 영향받는 사용자마다 `emitAccessChanged({ userId, projectId })`를 발행한다.
  - `softDeleteProject(db, actorId, projectId)`, `restoreProject(db, actorId, projectId)`, `listDeletedProjects(db, userId)`. 개인 프로젝트는 삭제 불가(`PERSONAL_PROJECT`).
  - `reassignOwner(db, adminId, projectId, newOwnerUserId)` — 관리자 전용, 대상을 owner로.
  - 개인 프로젝트에 멤버 추가·역할 변경 → `PERSONAL_PROJECT`.

- [ ] **Step 1: 실패하는 테스트 작성** (`projects.test.ts`)
  - `approving a user creates exactly one personal project` (두 번 호출해도 하나).
  - `co-owner has owner rights`: B를 owner로 올리면 B가 C를 초대(역할 설정) 가능.
  - `transferOwnership swaps roles`: A→B 이전 후 A=editor, B=owner.
  - `last owner cannot leave or be demoted` → `LAST_OWNER`.
  - `editor cannot change roles` → `FORBIDDEN`.
  - `personal project cannot have members or be deleted` → `PERSONAL_PROJECT`.
  - `soft-deleted project disappears from list and can be restored`.
  - `admin reassignOwner works when owner is banned`.
- [ ] **Step 2:** `npm test -- projects` → FAIL.
- [ ] **Step 3:** 구현.
- [ ] **Step 4:** `npm test -- projects` → PASS.
- [ ] **Step 5:** 커밋 `feat(projects): personal, co-ownership, transfer, trash`

---

### Task 6: 권한 계산과 초대

**Files:**
- Create: `src/server/authz/permissions.ts`, `src/server/services/invites.ts`, `src/app/api/invites/**`, `src/app/invite/[token]/page.tsx`
- Modify: `src/server/services/accounts.ts` (`signUp`에서 `inviteToken` 처리)
- Test: `tests/unit/permissions.test.ts`, `tests/services/invites.test.ts`

**Interfaces:**
- Produces:
  - `type MapRole = 'editor' | 'viewer'`; `type Access = 'admin' | 'owner' | 'editor' | 'viewer'`
  - `type MapAccess = { level: Access; isAdmin: boolean; projectRole: ProjectRole | null; mapRole: MapRole | null }` — 권한의 **출처**를 함께 들고 다닌다.
  - `resolveMapAccess(input: { isAdmin: boolean; projectRole: ProjectRole | null; mapRole: MapRole | null }): MapAccess | null` — `level`은 admin > owner > editor > viewer 중 최댓값, 모두 없으면 `null`.
  - `type Action = 'view' | 'comment' | 'edit' | 'deleteMap' | 'moveMap' | 'invite' | 'manageProject'`
  - `can(access: MapAccess | null, action: Action): boolean` — 스펙 §3.5 표: view·comment는 viewer 이상, edit는 editor 이상(맵 초대 editor 포함). **`deleteMap`·`moveMap`은 `projectRole`이 owner·editor이거나 admin일 때만** (맵 초대만 받은 editor는 불가). `invite`·`manageProject`는 `projectRole === 'owner'` 또는 admin.
  - `canCreateMapInProject(isAdmin: boolean, projectRole: ProjectRole | null): boolean` — owner·editor·admin만 (맵 초대만 받은 사람은 불가).
  - `getMapAccess(db, userId, mapId): Promise<MapAccess | null>` — DB 조회 + `resolveMapAccess`. 맵 또는 프로젝트가 삭제 상태면 `null`(관리자 제외). 정지·pending 사용자는 `null`.
  - `searchUsers(db, query: string, limit = 10): Promise<{ id; username; nickname }[]>` — active 사용자, username 앞부분 일치.
  - `inviteToProject(db, actorId, projectId, username, role: ProjectRole): Promise<void>` — owner만, 즉시 멤버가 됨, 이미 멤버면 역할 갱신.
  - `inviteToMap(db, actorId, mapId, username, role: MapRole): Promise<void>` — 그 맵 프로젝트의 owner만. 개인 프로젝트 맵이면 `PERSONAL_PROJECT`.
  - `removeMapInvite(db, actorId, mapId, userId): Promise<void>` — owner만, 이후 `emitAccessChanged({ userId, mapId })`.
  - `createSignupInvite(db, actorId, { projectId?: string; role?: ProjectRole; expiresInDays?: number }): Promise<{ token: string; url: string }>` — 기본 7일, 토큰 32바이트 무작위. projectId가 있으면 actor가 그 프로젝트 owner여야 함.
  - `consumeSignupInvite(db, token, newUserId): Promise<void>` — 만료·사용됨이면 `INVITE_INVALID`. 사용 시 계정 즉시 active + (projectId가 있으면) 그 역할로 멤버 추가.

- [ ] **Step 1: 실패하는 테스트 작성**
  - `permissions.test.ts`: `resolveMapAccess({isAdmin:false, projectRole:'viewer', mapRole:'editor'}).level === 'editor'`; `({false,'editor','viewer'}).level === 'editor'`; `({false,null,null}) === null`; `({true,null,null}).level === 'admin'`; viewer → `can(_, 'comment') === true`, `can(_, 'edit') === false`; project editor → `can(_, 'invite') === false`; **map-only editor (`projectRole:null, mapRole:'editor'`) → `can(_, 'edit') === true`, `can(_, 'deleteMap') === false`, `can(_, 'moveMap') === false`**; project editor → `can(_, 'deleteMap') === true`; `canCreateMapInProject(false, null) === false`.
  - `invites.test.ts`: `map-only invitee sees only that map` (`getMapAccess`가 그 맵은 viewer, 같은 프로젝트 다른 맵은 null); `editor cannot invite` → `FORBIDDEN`; `cannot invite into personal project map` → `PERSONAL_PROJECT`; `signup invite activates account and joins project`; `expired invite rejected` → `INVITE_INVALID`; `invite cannot be used twice`; `searchUsers excludes pending users`.
- [ ] **Step 2:** `npm test -- permissions invites` → FAIL.
- [ ] **Step 3:** 구현.
- [ ] **Step 4:** `npm test -- permissions invites` → PASS.
- [ ] **Step 5:** 커밋 `feat(authz): map access resolution and invites`

---

### Task 7: 마인드맵 문서 모델 (Yjs 트리·개요·템플릿·배치)

**Files:**
- Create: `src/lib/mindmap/doc.ts`, `src/lib/mindmap/outline.ts`, `src/lib/mindmap/templates.ts`, `src/lib/mindmap/layout.ts`
- Test: `tests/unit/mindmap-doc.test.ts`, `tests/unit/outline.test.ts`, `tests/unit/layout.test.ts`

**Interfaces:**
- Produces:
  - Yjs 구조: `doc.getMap('nodes')` = `Y.Map<id, Y.Map>`; 노드 필드 `id`, `parentId`(루트는 `null`), `text`, `order`(number, 형제 정렬), `collapsed`, `color`(null 가능), `emoji`, `icon`, `note`, `link`, `imageUrl`, `checked`(null=체크박스 없음). `doc.getMap('meta')`의 `rootId`.
  - `type NodeData = { id: string; parentId: string | null; text: string; order: number; collapsed: boolean; color: string | null; emoji: string | null; icon: string | null; note: string; link: string | null; imageUrl: string | null; checked: boolean | null }`
  - `type TreeNode = NodeData & { children: TreeNode[] }`
  - `initDoc(doc: Y.Doc, rootText: string): string` (rootId 반환)
  - `addChild(doc, parentId, text = ''): string`, `addSibling(doc, nodeId, text = ''): string` (루트에 형제 추가 시 `ROOT_NODE`)
  - `updateNode(doc, id, patch: Partial<Omit<NodeData,'id'|'parentId'>>): void`
  - `deleteSubtree(doc, id): void` (루트면 `ROOT_NODE`)
  - `moveNode(doc, id, newParentId, index: number): void` (자기 자손 아래로 → `CYCLE`)
  - `getTree(doc): TreeNode` — 루트에서 출발해 방문한 노드를 기록하며 내려간다. 부모가 없어진 노드, 루트에 닿지 않는 순환(두 사람이 동시에 X를 Y 아래로·Y를 X 아래로 옮긴 경우)은 결과에서 빠지고 무한 반복하지 않는다.
  - `toOutline(doc): string` — `- 텍스트` 줄, 깊이당 공백 2칸, 첫 줄이 루트
  - `fromOutline(doc, outline: string): string` — 빈 문서에 개요로 트리 생성, rootId 반환
  - `TEMPLATES: Record<TemplateKey, { label: string; description: string; outline: string }>`; `TemplateKey = 'blank' | 'brainstorm' | 'schedule' | 'features' | 'docOutline' | 'kids'` (라벨: 빈 맵 / 브레인스토밍 / 일정 정리 / 기능 정리 / 문서 개요 / 키즈)
  - `layoutTree(tree: TreeNode, opts: { nodeWidth: (n: TreeNode) => number; nodeHeight: number; hGap: number; vGap: number }): { positions: Record<string, { x: number; y: number; side: 'left' | 'right' | 'root' }> }` — 루트 (0,0), 1단계 자식은 순서대로 오른쪽·왼쪽 번갈아, 각 쪽은 d3-hierarchy `tree()`로 배치, 접힌 노드의 자손은 제외.

- [ ] **Step 1: 실패하는 테스트 작성**
  - `mindmap-doc.test.ts`: `addChild then getTree has child under root`; `addSibling places right after node` (order); `deleteSubtree removes descendants`; `deleting root throws ROOT_NODE`; `moveNode into own descendant throws CYCLE`; **`concurrent delete and add converge`**: 두 Y.Doc A·B 동기화, A가 가지 X 삭제·B가 X 아래 Y 추가를 각자 한 뒤 업데이트 교환 → 두 문서의 `getTree`가 같고, Y가 없다. **`concurrent cross reparent does not loop`**: A가 X를 Y 아래로, B가 Y를 X 아래로 동시에 옮긴 뒤 동기화 → `getTree`가 끝나고(시간 제한 1초) 두 문서 결과가 같다.
  - `outline.test.ts`: `round trip`: `fromOutline` → `toOutline`이 입력과 같다 (3단계 깊이, 한글); 모든 `TEMPLATES[k].outline`이 `fromOutline`으로 파싱된다.
  - `layout.test.ts`: 루트 위치 (0,0); 루트 자식 4개 → side가 right,left,right,left; 접힌 노드의 자식은 positions에 없다; 같은 쪽 형제끼리 y가 겹치지 않는다.
- [ ] **Step 2:** `npm test -- mindmap outline layout` → FAIL.
- [ ] **Step 3:** 구현.
- [ ] **Step 4:** `npm test -- mindmap outline layout` → PASS.
- [ ] **Step 5:** 커밋 `feat(mindmap): yjs tree model, outline, templates, layout`

---

### Task 8: 맵 서비스 — 생성·목록·정리·휴지통·활동 기록

**Files:**
- Create: `src/server/services/maps.ts`, `src/app/api/maps/**`, `src/app/api/folders/**`
- Test: `tests/services/maps.test.ts`

**Interfaces:**
- Consumes: `getMapAccess`, `canCreateMapInProject`, `getProjectRole`, `initDoc`/`fromOutline`/`TEMPLATES`, `toKstDay`.
- Produces:
  - `createMap(db, userId, { projectId?: string; title: string; templateKey: TemplateKey; folderId?: string }): Promise<MapRow>` — projectId 없으면 개인 프로젝트. 템플릿 개요로 Yjs 문서를 만들어 `ydoc`에 저장, `map_activity('created', toKstDay(now))` 기록.
  - `listMaps(db, userId, filter: { projectId?: string; folderId?: string; tag?: string; favoritesOnly?: boolean; query?: string; sort: 'updated' | 'created' }): Promise<MapListItem[]>` — 접근 가능한 맵만 (프로젝트 멤버 + 맵 초대). `MapListItem = { id, title, projectId, projectName, templateKey, tags, createdAt, updatedAt, isFavorite, access, sharedWithMe: boolean }`. `query`는 제목·태그 검색.
  - `listMapActivity(db, userId, range: { from: string; to: string }): Promise<{ day: string; mapId: string; title: string; kind: 'created' | 'edited' }[]>` — 맵·날짜·종류별 한 줄.
  - `recordMapEdited(db, mapId, userId, at: Date): Promise<void>` — `updatedAt` 갱신 + 그날(KST) `edited` 활동 upsert. (Task 9가 호출)
  - `renameMap`, `setMapTags(db, userId, mapId, tags: string[])`, `setFavorite(db, userId, mapId, on: boolean)`, `moveMapToProject(db, userId, mapId, targetProjectId)` (원래 맵에 `can(_, 'moveMap')` + 대상 프로젝트에 `canCreateMapInProject`; 맵 초대는 제거하고 제거된 사용자마다 `emitAccessChanged`), `createFolder`, `moveMapToFolder`.
  - `softDeleteMap` (`can(_, 'deleteMap')`, 삭제 후 그 맵에 접근하던 사용자들에게 `emitAccessChanged`), `restoreMap`, `listTrash(db, userId)`, `purgeMap` (휴지통에서 영구 삭제, 프로젝트 owner만).
  - 모든 쓰기 함수는 `can(access, ...)`로 검사, 실패 시 `FORBIDDEN`.

- [ ] **Step 1: 실패하는 테스트 작성** (`maps.test.ts`)
  - `createMap without project goes to personal project`.
  - `createMap from template has template outline` (`toOutline` 결과가 `TEMPLATES.brainstorm.outline`과 같다).
  - `map-only editor cannot create map in that project` → `FORBIDDEN`.
  - `listMaps shows shared map with sharedWithMe=true`.
  - `search by title and tag`.
  - `favorites filter`.
  - **`edit at KST morning is recorded on KST day`**: `recordMapEdited(db, mapId, userId, new Date('2026-11-26T23:30:00Z'))` → `listMapActivity`에 `{ day: '2026-11-27', kind: 'edited' }`.
  - `multiple edits same day produce one edited activity`.
  - `viewer cannot delete map` → `FORBIDDEN`; `soft-deleted map leaves list and appears in trash; restore brings it back`.
  - **`map-only editor cannot delete map`** → `FORBIDDEN`; **`map-only editor cannot move map to their own project`** → `FORBIDDEN`.
  - `moveMapToProject removes map invites and emits accessChanged for each removed user`.
- [ ] **Step 2:** `npm test -- maps` → FAIL.
- [ ] **Step 3:** 구현.
- [ ] **Step 4:** `npm test -- maps` → PASS.
- [ ] **Step 5:** 커밋 `feat(maps): map service, listing, trash, activity`

---

### Task 9: 실시간 편집 서버 (Hocuspocus)

**Files:**
- Create: `src/server/collab/auth.ts`, `src/server/collab/server.ts`, `src/server/services/versions.ts`
- Modify: `server.ts` (`/collab` 업그레이드 연결)
- Test: `tests/services/collab.test.ts`, `tests/services/versions.test.ts`

**Interfaces:**
- Consumes: `getMapAccess`, `can`, `recordMapEdited`, `onUserBanned`, Better Auth 세션 검증(`auth.api.getSession`).
- Produces:
  - 문서 이름 규칙: `map:<mapId>`.
  - `authenticateCollab(db, auth, { token: string; documentName: string }): Promise<{ userId: string; readOnly: boolean; nickname: string }>` — 토큰은 클라이언트가 `/api/collab-token`(로그인 세션으로 발급, 5분 유효 서명 토큰)에서 받는다. 서명 확인 뒤 **매 연결마다 DB에서** 사용자 정지·status와 `getMapAccess`를 다시 확인한다. 접근 없음 → `FORBIDDEN`, `can(access,'edit')`가 아니면 `readOnly: true`.
  - `type CollabHandle = { hocuspocus: Hocuspocus; handleUpgrade(req, socket, head): void; disconnectUser(userId: string, scope?: { mapId?: string; projectId?: string }): void; replaceDocument(mapId: string, snapshot: Uint8Array): Promise<void> }`
  - `createCollabServer(deps: { db: DB; auth: Auth }): CollabHandle` — `server.ts`에서 만들어 `getRuntime().collab`에 넣는다.
    - `onAuthenticate` → `authenticateCollab`, `connection.readOnly` 설정.
    - `onLoadDocument` → `map.ydoc` 적용.
    - `onStoreDocument`(debounce 2초) → `map.ydoc` 저장 + 변경을 만든 사용자마다 `recordMapEdited`.
    - 맵 편집이 10분 이상 이어지면 자동 버전 1개 (`createVersion(..., label: '자동 저장')`).
    - `onUserBanned` 구독 → `disconnectUser(userId)` (전체). `onAccessChanged` 구독 → `disconnectUser(userId, { mapId, projectId })` (해당 맵·프로젝트 문서만). 끊긴 클라이언트는 새 토큰으로 다시 연결하고 새 권한을 받는다.
  - 라우트(버전 복원 등)는 `getRuntime().collab`으로 실행 중인 인스턴스를 얻는다. 인자로 넘기지 않는다.
  - `/api/collab-token` 라우트: `{ token }` 반환.
  - `createVersion(db, mapId, userId, label?: string): Promise<VersionRow>`, `listVersions(db, userId, mapId)`, `restoreVersion(db, collab: CollabHandle, userId, versionId): Promise<void>` — 복원 전 현재 상태를 `'복원 전 자동 저장'` 버전으로 남기고, `collab.replaceDocument`로 열린 문서 내용을 스냅샷으로 교체(edit 권한 필요). 라우트에서는 `getRuntime().collab`을 넘긴다.

- [ ] **Step 1: 실패하는 테스트 작성**
  - `collab.test.ts` (테스트용 HTTP 서버 + `@hocuspocus/provider` + `ws` 사용):
    - `editor edit is persisted`: 편집자 provider로 `addChild` → 2초+ 후 DB의 `ydoc`을 적용한 문서에 노드 존재, `map_activity`에 edited.
    - **`viewer connection is read-only`**: 보기 권한 provider로 `addChild` → DB 문서에 반영 안 됨.
    - `no access is rejected`: 권한 없는 사용자 토큰 → 인증 실패 이벤트.
    - **`banned user is disconnected`**: 연결 후 `emitUserBanned(userId)` → provider가 끊기고, 같은 토큰으로 재연결 실패.
    - **`removed member is disconnected and cannot reconnect`**: `removeMember` 후 연결 끊김, 재연결 시 인증 실패.
    - **`demoted to viewer reconnects read-only`**: 역할을 viewer로 바꾼 뒤 재연결한 provider의 수정이 저장되지 않음.
    - **`banned user's still-valid token is rejected`**: 정지 후 5분 안 된 기존 토큰으로 새 연결 → 실패 (DB 재확인).
  - `versions.test.ts`: `restoreVersion brings back old tree and keeps a pre-restore version`; `viewer cannot restore` → `FORBIDDEN`.
- [ ] **Step 2:** `npm test -- collab versions` → FAIL.
- [ ] **Step 3:** 구현 (Hocuspocus 서버 API를 ctx7로 확인).
- [ ] **Step 4:** `npm test -- collab versions` → PASS.
- [ ] **Step 5:** 커밋 `feat(collab): hocuspocus server with auth, persistence, versions`

---

### Task 10: 디자인 시스템·앱 셸·대시보드 — ✋ 사용자 확인 지점

**Files:**
- Create: `src/app/globals.css`(토큰), `src/components/shell/AppShell.tsx`, `src/components/shell/ThemeSwitch.tsx`, `src/app/(app)/layout.tsx`, `src/app/(app)/page.tsx`, `src/app/(app)/projects/page.tsx`, `src/app/(app)/projects/[projectId]/settings/page.tsx`(멤버·초대·소유권), `src/app/(app)/settings/page.tsx`(내 정보·테마·연락처)
- Test: `tests/e2e/shell.spec.ts`

**Interfaces:**
- Consumes: `listProjectsForUser`, `listMaps`, Task 14의 일정은 아직 없으므로 대시보드 "다가오는 일정" 칸은 Task 14에서 채운다(이 태스크에서는 빈 상태 문구).
- Produces: 테마 2종 — `data-theme="default"` / `data-theme="kids"`를 `<html>`에, CSS 변수 토큰(색·모서리·그림자·글꼴 크기). 사용자 `theme` 필드로 저장. 앱 셸 = 왼쪽 사이드바(대시보드, 프로젝트, 일정, 관리자) + 상단 바(검색, 내 메뉴). 태블릿 세로에서는 사이드바가 접힌다. 터치 대상 최소 44px.

- [ ] **Step 1:** UI UX Pro Max 스킬(`ui-ux-pro-max:ui-ux-pro-max`, `ui-ux-pro-max:design-system`)로 "가족·팀 공용 마인드맵 서비스" 디자인 토큰 2벌(기본/키즈)과 글꼴(한글 지원, 예: Pretendard) 선정.
- [ ] **Step 2: 실패하는 테스트 작성** (`shell.spec.ts`): `dashboard shows project cards with 개인 first`; `theme switch to kids sets data-theme=kids and persists after reload`; `tablet-portrait: sidebar collapses to menu button` (tablet-portrait 프로젝트에서만); `project settings: owner can add co-owner and transfer ownership`.
- [ ] **Step 3:** `npm run e2e -- shell` → FAIL.
- [ ] **Step 4:** 구현.
- [ ] **Step 5:** `npm run e2e -- shell` → PASS.
- [ ] **Step 6: ✋ 사용자 확인** — 내장 브라우저로 대시보드를 기본·키즈 테마, 데스크톱·태블릿 크기로 띄워 스크린샷을 보여주고 디자인 승인을 받는다. 수정 요청은 이 태스크 안에서 반영.
- [ ] **Step 7:** 커밋 `feat(ui): design tokens, themes, app shell, dashboard`

---

### Task 11: 맵 에디터 UI — 데스크톱·태블릿 — ✋ 사용자 확인 지점

**Files:**
- Create: `src/lib/mindmap/keyboard.ts`, `src/components/mindmap/MapEditor.tsx`, `src/components/mindmap/MindNode.tsx`, `src/components/mindmap/NodeToolbar.tsx`(색·이모지·아이콘·체크박스·메모·링크·이미지), `src/components/mindmap/Presence.tsx`, `src/components/mindmap/useCollabDoc.ts`, `src/app/(app)/maps/[mapId]/page.tsx`, `src/app/api/uploads/route.ts`(노드 이미지, `runtime/uploads/`에 저장, 10MB 제한, 이미지 형식만)
- Test: `tests/unit/keyboard.test.ts`, `tests/e2e/editor.spec.ts`

**Interfaces:**
- Consumes: `doc.ts` 함수 전부, `layoutTree`, `/api/collab-token`, Hocuspocus provider, `getMapAccess`(페이지에서 읽기 전용 여부).
- Produces:
  - `useCollabDoc(mapId): { doc: Y.Doc; status: 'connecting' | 'connected' | 'offline' | 'noAccess'; readOnly: boolean; awareness }` — provider의 `token`을 **함수**로 넘겨 연결·재연결 때마다 `/api/collab-token`에서 새 토큰을 받는다 (와이파이가 5분 넘게 끊겼다 돌아와도 다시 연결됨). 인증 실패면 `noAccess` → "이 맵에 접근할 수 없습니다" 화면.
  - `resolveKey(e: { key: string; isComposing: boolean; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }, mode: 'select' | 'edit'): EditorCommand | null` — `EditorCommand = 'addChild' | 'addSibling' | 'delete' | 'startEdit' | 'commitEdit' | 'cancelEdit' | 'undo' | 'redo' | 'navUp' | 'navDown' | 'navLeft' | 'navRight'`. 규칙: `isComposing`이면 항상 `null`; select 모드 **(사용자 결정 2026-11-27로 변경)** Space=addChild+즉시 편집, Tab=addSibling+즉시 편집(루트는 addChild), Enter·F2=startEdit, Delete/Backspace=delete, Ctrl/⌘+Z=undo, Ctrl/⌘+Shift+Z·Ctrl+Y=redo, 화살표=nav; edit 모드 Enter=commitEdit, Escape=cancelEdit, Shift+Enter=null(줄바꿈 허용).
  - 실행 취소: `Y.UndoManager`(내 변경만 되돌림).
  - 터치: 한 손가락 끌기=캔버스 이동(빈 곳)·노드 옮기기(노드를 길게 누른 뒤), 두 손가락=확대·축소, 노드 탭=선택, 두 번 탭=편집, 길게 누르기=노드 메뉴(자식 추가·형제 추가·삭제·꾸미기·댓글). 선택된 노드 옆에 `+` 큰 버튼(터치용 자식 추가).
  - 다른 사용자 커서·선택은 awareness로 닉네임 색 표시.
  - 연결 상태 배지: "저장됨 / 연결 중 / 오프라인(다시 연결되면 자동 반영)". 읽기 전용이면 "보기 전용" 배지, 편집 UI 숨김.

- [ ] **Step 1: 실패하는 테스트 작성**
  - `keyboard.test.ts`: **`Enter while composing Korean returns null`** (`{key:'Enter', isComposing:true}` → `null`, 두 모드 모두); `Tab in select mode adds child`; `Enter in edit mode commits`; `Shift+Enter in edit mode returns null`; `Ctrl+Z undo, Ctrl+Shift+Z redo, Meta+Z undo`.
  - `editor.spec.ts`:
    - `desktop: Tab adds child and typing sets its text` (노드 텍스트 "아이디어 1" 표시).
    - `desktop: two browser contexts see each other's edits` (B 화면에 A가 만든 노드가 3초 안에 보임, A 커서 닉네임 표시).
    - `desktop: viewer sees 보기 전용 badge and no add button`.
    - `tablet-landscape: tap selects, + button adds child, long-press opens node menu`.
    - `tablet-landscape: pinch zoom changes viewport zoom` (React Flow 뷰포트 transform 배율 변화 확인, CDP 터치 이벤트).
    - `undo removes last added node`.
    - **`real server: banned editor's editor goes to noAccess`** (관리자 컨텍스트에서 정지 → 편집자 화면이 "이 맵에 접근할 수 없습니다"로 바뀜; 라우트와 실시간 서버의 이벤트 공유 확인).
    - `reconnect after token expiry`: 시계를 6분 앞당기고(`page.clock`) 연결을 끊었다 복구 → 상태가 다시 `connected`.
- [ ] **Step 2:** `npm test -- keyboard` 및 `npm run e2e -- editor` → FAIL.
- [ ] **Step 3:** 구현 (React Flow 커스텀 노드·터치 옵션 문서를 ctx7로 확인).
- [ ] **Step 4:** 두 명령 모두 → PASS.
- [ ] **Step 5: ✋ 사용자 확인** — 내장 브라우저로 데스크톱과 태블릿 크기에서 에디터를 시연(스크린샷)하고 편집 느낌·모양 승인을 받는다. 가능하면 사용자가 실제 태블릿으로 사내망 주소에 접속해 직접 써본다.
- [ ] **Step 6:** 커밋 `feat(editor): collaborative mind map editor with touch support`

---

### Task 12: 댓글과 버전 기록 UI

**Files:**
- Create: `src/server/services/comments.ts`, `src/app/api/comments/**`, `src/app/api/versions/**`, `src/components/mindmap/CommentsPanel.tsx`, `src/components/mindmap/VersionsPanel.tsx`
- Test: `tests/services/comments.test.ts`, `tests/e2e/comments-versions.spec.ts`

**Interfaces:**
- Consumes: `getMapAccess`, `can(...,'comment')`, `createVersion`/`listVersions`/`restoreVersion`.
- Produces:
  - `addComment(db, userId, { mapId, nodeId, body }): Promise<CommentRow>` (body 1~2000자), `listComments(db, userId, mapId): Promise<(CommentRow & { nickname })[]>`, `resolveComment(db, userId, commentId)` (작성자 또는 edit 권한), `deleteComment` (작성자 또는 owner).
  - 댓글이 있는 노드에 💬 숫자 배지. 패널에서 댓글 누르면 그 노드로 이동.
  - 버전 패널: 목록(시각·만든 사람·라벨), "지금 버전 저장", "이 버전으로 복원"(확인 대화상자).

- [ ] **Step 1: 실패하는 테스트 작성**
  - `comments.test.ts`: `viewer can comment`; `no-access user cannot comment` → `FORBIDDEN`; `empty body rejected` → `VALIDATION`; `only author or owner can delete`.
  - `comments-versions.spec.ts`: `comment badge appears on node`; `save version then restore brings back deleted node`.
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3:** 구현.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** 커밋 `feat(editor): comments and version history`

---

### Task 13: 맵 목록 화면 — 달력·날짜순 목록·카드

**Files:**
- Create: `src/components/maps/MapListView.tsx`(보기 전환), `src/components/maps/MapCalendar.tsx`, `src/components/maps/MapTable.tsx`, `src/components/maps/MapCards.tsx`, `src/components/maps/NewMapDialog.tsx`(프로젝트·템플릿 선택), `src/app/(app)/projects/[projectId]/page.tsx`, `src/app/(app)/maps/page.tsx`(전체·공유받은 맵), `src/app/(app)/trash/page.tsx`
- Test: `tests/e2e/map-list.spec.ts`

**Interfaces:**
- Consumes: `listMaps`, `listMapActivity`, `createMap`, `TEMPLATES`, 폴더·태그·즐겨찾기·휴지통 API.
- Produces: 보기 전환 상태는 URL 쿼리 `?view=calendar|list|cards` (기본 cards). 달력 칸에는 그날 작성(🧠)·수정(·) 맵 제목, 누르면 맵 열기. "공유받은 맵" 영역은 `sharedWithMe` 맵.

- [ ] **Step 1: 실패하는 테스트 작성** (`map-list.spec.ts`): `create map from 브레인스토밍 template opens editor with template nodes`; `calendar view shows map on its created day and opens it on click`; `after editing, map appears as edited on today in calendar`; `list view sorted by updated desc`; `switching view keeps it in URL after reload`; `delete moves map to trash and restore returns it`; `map-only invitee sees map under 공유받은 맵`.
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3:** 구현.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** 커밋 `feat(maps): calendar, list and card views`

---

### Task 14: 일정 — 관리표·달력·대시보드

**Files:**
- Create: `src/server/services/schedule.ts`, `src/app/api/schedule/**`, `src/components/schedule/ScheduleTable.tsx`, `src/components/schedule/ScheduleCalendar.tsx`, `src/app/(app)/schedule/page.tsx`, 프로젝트 화면에 "일정" 탭
- Modify: `src/app/(app)/page.tsx` (다가오는 일정 칸)
- Test: `tests/services/schedule.test.ts`, `tests/e2e/schedule.spec.ts`

**Interfaces:**
- Consumes: `getProjectRole`, `listMapActivity`.
- Produces:
  - `ScheduleInput = { projectId: string; title: string; startDate: string; endDate: string; assignee?: string; status?: 'planned' | 'in_progress' | 'done'; mapId?: string; memo?: string }` (날짜 `'YYYY-MM-DD'`, `endDate >= startDate`, 아니면 `VALIDATION`; mapId는 같은 프로젝트 맵만)
  - `createScheduleItem(db, userId, input)`, `updateScheduleItem(db, userId, id, patch)`, `deleteScheduleItem(db, userId, id)` — 프로젝트 owner·editor만 (맵 초대만 받은 사람은 불가)
  - `listScheduleItems(db, userId, { projectId?: string; from: string; to: string; status?: ... }): Promise<ScheduleRow[]>` — 기간이 겹치는 항목, 내가 멤버인 프로젝트 전체(관리자는 전체)
  - `getCalendarEntries(db, userId, { from, to, includeMapActivity: boolean }): Promise<CalendarEntry[]>`; `CalendarEntry = { kind: 'schedule'; item: ScheduleRow } | { kind: 'mapCreated' | 'mapEdited'; day: string; mapId: string; title: string }`
  - `listUpcoming(db, userId, days = 14): Promise<ScheduleRow[]>` — 오늘(KST)부터, 완료 제외, 시작일 순.
  - 관리표: 칸 = 제목, 기간, 담당, 상태, 연결된 맵, 메모. 칸 안에서 바로 고치기, 상태 필터, 정렬. 연결된 맵을 누르면 맵 열기.
  - 달력: 월 보기, "맵 기록 보기" 토글(기본 켬, 상태는 URL 쿼리).

- [ ] **Step 1: 실패하는 테스트 작성**
  - `schedule.test.ts`: `end before start rejected`; `viewer cannot create` → `FORBIDDEN`; `map-only invitee cannot see project schedule`; `list returns items overlapping range across my projects`; `calendar entries include map activity only when toggled`; `upcoming excludes done and past items`; `mapId from another project rejected` → `VALIDATION`.
  - `schedule.spec.ts`: `add item in 관리표 and see it on calendar`; `inline status change persists`; `맵 기록 보기 toggle hides map entries`; `dashboard shows upcoming item`.
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3:** 구현.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** 커밋 `feat(schedule): management table, calendar, dashboard upcoming`

---

### Task 15: AI 정리 — 가지 확장·가지 정리·요약·문서화

**Files:**
- Create: `src/server/ai/client.ts`, `src/server/ai/branch.ts`, `src/server/ai/usage.ts`, `src/app/api/ai/**`, `src/components/mindmap/AiPreviewDialog.tsx`
- Modify: 노드 메뉴(`NodeToolbar`, 길게 누르기 메뉴)에 AI 항목 추가
- Test: `tests/services/ai.test.ts`, `tests/e2e/ai.spec.ts`

**Interfaces:**
- Consumes: `toOutline`, `getMapAccess`, `can(...,'edit')`, `getSetting('ai.monthlyLimit', 300)`, Yjs 조작 함수(적용 시).
- Produces:
  - `interface AiClient { generate<T>(req: { system: string; prompt: string; schema: z.ZodType<T>; effort: 'low' | 'medium' | 'high' }): Promise<T> }`
  - `createAnthropicAiClient(apiKey: string): AiClient` — `@anthropic-ai/sdk`, 모델 `claude-opus-5-5`, structured outputs(`output_config.format`, `client.messages.parse`), `fallbacks: "default"` + 베타 `server-side-fallback-2026-07-01`, `stop_reason === 'refusal'`이면 `AppError('VALIDATION')`과 "AI가 이 요청을 처리하지 못했습니다" 메시지. (claude-api 스킬 TypeScript 문서로 정확한 호출 형태 확인)
  - `expandBranch(ai, { mapOutline: string; nodePath: string[]; count?: number }): Promise<string[]>` — 기본 5개, 기존 자식과 겹치지 않는 하위 아이디어, effort `low`.
  - `organizeBranch(ai, { subtreeOutline: string }): Promise<string>` — 같은 내용을 묶고 이름을 다듬은 새 개요(원래 항목 누락 금지), effort `medium`.
  - `summarizeMap(ai, { mapOutline: string }): Promise<string>` — 5줄 이내 요약.
  - `mapToDocument(ai, { title: string; mapOutline: string }): Promise<string>` — Markdown 문서.
  - `checkAndRecordUsage(db, userId, now = new Date()): Promise<{ used: number; limit: number }>` — 이번 달(KST) 사용 횟수가 한도 이상이면 `AI_LIMIT`, 아니면 1 증가.
  - API는 결과만 돌려주고 문서는 바꾸지 않는다. 미리보기 대화상자에서 "적용"을 누르면 클라이언트가 Yjs에 반영(확장=자식 추가, 정리=그 가지 하위 교체). 요약·문서는 보기 + 복사 + Markdown 저장.

- [ ] **Step 1: 실패하는 테스트 작성** (`ai.test.ts`, 가짜 `AiClient` 사용)
  - `expandBranch returns requested count and passes node path in prompt`.
  - `organizeBranch result keeps every original item text` (가짜 응답이 항목을 빠뜨리면 `VALIDATION`으로 거부하는 검사 포함).
  - `usage limit blocks after limit reached` (한도 2로 설정 → 세 번째 `AI_LIMIT`).
  - `usage resets in new KST month`.
  - `viewer cannot call expand` → `FORBIDDEN`.
  - `ai.spec.ts` (서버를 `AI_FAKE=1` 환경변수로 띄워 가짜 클라이언트 사용): `가지 확장 shows preview and apply adds children`; `cancel leaves map unchanged`.
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3:** 구현.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5: 실제 API 한 번 확인** — 사용자가 `.env`에 키를 넣은 뒤, 사용자 동의를 받고 가지 확장 1회를 실제로 호출해 결과를 보여준다 (비용 발생 안내).
- [ ] **Step 6:** 커밋 `feat(ai): branch expand/organize, summary, document with preview`

**Amendments (사용자 결정 2026-11-27, 위 내용보다 우선):**
- **모델은 기능별**: `expandBranch`·`summarizeMap` = `claude-haiku-5-5` (effort `low`), `organizeBranch` = `claude-sonnet-5-5` (effort `low`), `mapToDocument` = `claude-sonnet-5-5` (effort `medium`). `AiClient.generate` 요청에 `model`을 받는다. 기능별 모델은 `app_setting` 키 `ai.model.expand|summarize|organize|document`로 관리자 화면에서 바꿀 수 있다(기본값 위). Sonnet 호출만 `fallbacks: "default"` 베타를 붙이고, Haiku는 서버 측 fallback이 없으므로 `refusal`을 직접 처리. 고정 system 프롬프트에 프롬프트 캐싱.
- **사용량 기록**: 호출마다 `ai_call_log`(userId, feature, model, inputTokens, outputTokens, cacheReadTokens, via 'api'|'cli', costUsdEstimate, createdAt) 저장 (새 마이그레이션). 단가표는 코드 상수(Opus 5.5 $4/$20, Sonnet 5.5 $2/$10, Haiku 5.5 $0.10/$0.50 per MTok; 캐시 읽기는 해당 모델 문서값). `/admin/ai`: 이번 달 총 예상 비용, `ai.creditBudgetUsd`(기본 100) 대비 비율, 사용자별·기능별 표.
- **크레딧 소진**: Anthropic API가 크레딧 부족(잔액 부족) 오류를 내면 `app_setting` `ai.creditExhausted = { since }`로 전환. 1시간마다(서버 타이머) 또는 `/admin/ai`의 「충전 완료」 버튼으로 가벼운 Haiku 호출을 시도해 성공하면 해제. 소진 중 일반 사용자 → `AppError('AI_EXHAUSTED')`, UI 문구 "AI 사용량이 모두 소진되었습니다. 관리자에게 문의해 주세요"; 관리자 화면 경고 배너.
- **마스터 전용 CLI 대체**: 소진 중이고 요청자가 `ai.cliFallbackUserId`(관리자 화면에서 지정, 기본 없음)와 같으면 `createClaudeCliClient()`로 처리: 이 PC의 `claude` CLI를 `-p` 헤드리스로, **모든 도구 비활성화**(`--tools ""` 등 현재 CLI 문서로 확인), 빈 전용 작업 폴더(`runtime/ai-cli/`), JSON 출력 → zod 검증, 동시 1건 큐, 120초 시간 제한, 로그 `via='cli'`. 다른 사용자의 요청은 절대 CLI로 보내지 않는다(약관). 테스트에서는 CLI 실행 함수를 주입해 가짜로 대체.
- 추가 테스트: `exhausted error flips state and non-master gets AI_EXHAUSTED`, `master request goes to CLI client when exhausted`, `non-master never reaches CLI client`, `recheck clears exhausted state`, `usage log records tokens and estimated cost`, `per-feature model setting is used`.
- 실제 API 호출 확인(Step 5)과 실제 CLI 호출 확인은 사용자 동의 후에만.
- **CLI 격리 강화**: 도구 끔 + 빈 폴더로는 부족. 헤드리스 `claude`가 사용자 수준 hooks·plugins·MCP 서버·`~/.claude/rules`·메모리 플러그인(claude-mem 등)을 불러오지 않도록 하는 플래그를 **`claude --help`/공식 문서에서 확인**(기억에 의존 금지)하고, 실제 실행으로 아무것도 로드되지 않음을 증명(보고서에 근거). 프롬프트는 **stdin**으로만 전달(명령줄 인자 금지, Windows `.cmd` shim에서 `shell: true` 금지 — 맵 텍스트는 다른 사용자 입력).
- **소진 감지는 정확한 오류만**: claude-api 스킬의 error-codes 문서에서 크레딧 부족 오류의 정확한 형태를 확인해 그것만 소진으로 판정. 429·401·5xx·네트워크 오류는 소진으로 바꾸지 않는다(테스트 포함).
- `AI_FAKE=1`이면 실제 클라이언트도, 1시간 재확인 타이머도 만들지 않는다.

---

### Task 16: 내보내기 — Markdown·PNG

**Files:**
- Create: `src/components/mindmap/ExportMenu.tsx`, `src/app/api/maps/[mapId]/export.md/route.ts`
- Test: `tests/e2e/export.spec.ts`

**Interfaces:**
- Consumes: `toOutline`, `getMapAccess`(view 이상).
- Produces: Markdown = `# <맵 제목>` + 빈 줄 + `toOutline` 결과, 파일명 `<제목>.md`. PNG = 현재 맵 전체(화면 밖 포함)를 `html-to-image`로 2배 해상도, 배경은 현재 테마 배경색, 파일명 `<제목>.png`.

- [ ] **Step 1: 실패하는 테스트 작성** (`export.spec.ts`): `markdown download starts with # title and contains all node texts`; `png download is a valid PNG larger than 10KB`; `viewer can export`.
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3:** 구현.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** 커밋 `feat(export): markdown and png export`

**Amendments (사용자 결정 2026-11-27):** Word·PowerPoint·한글 내보내기 추가.
- `src/server/export/` 에 `mapToDocx(title, tree): Promise<Buffer>` (npm `docx`: 제목 + 단계별 제목/글머리 목록, 메모는 본문 단락, 체크박스는 ☐/☑), `mapToPptx(title, tree): Promise<Buffer>` (npm `pptxgenjs`: 표지 1장 + 1단계 가지마다 슬라이드 1장, 하위는 글머리; 테마 색 반영), `mapToHwpx(title, tree): Promise<Buffer>` (우선 kordoc의 Markdown→HWPX 생성 라이브러리/CLI를 검토 — 라이선스(MIT)·Windows 런타임 확인; 불가하면 최소 OWPML 템플릿을 저장소에 두고 내용을 채우는 방식).
- 라우트 `GET /api/maps/[mapId]/export?format=md|docx|pptx|hwpx` (view 이상), 올바른 Content-Type·한글 파일명(`Content-Disposition` RFC 5987).
- 내보내기 메뉴: Markdown / PNG / Word / PowerPoint / 한글.
- 검증 테스트: 생성 파일을 다시 읽어 모든 노드 텍스트가 들어 있는지 확인 — docx·pptx는 zip 안 XML 파싱(또는 MarkItDown), hwpx는 kordoc 파싱. e2e: 세 형식 다운로드가 비어 있지 않은 유효한 zip.
- 한글 프로그램에서 실제로 열리는지는 사용자 확인 항목(✋)으로 남긴다. kordoc으로 만든 HWPX를 kordoc으로 다시 읽는 검증은 순환이므로, 사용자가 한글에서 열어 보기 전까지 HWPX는 "미검증"으로 표시. kordoc을 서버 의존성으로 넣기 전에 설치 크기·하위 의존성(PDF/OCR 등)을 확인하고, 무거우면 필요한 부분만 쓰거나 템플릿 방식으로.
- 커밋 `feat(export): word, powerpoint and hwpx export`

---

### Task 17: 운영 준비 — 실제 DB 연결·실행·등록

**Files:**
- Create: `docs/RUNBOOK.md`
- Modify: `package.json` (`db:migrate` 스크립트)

**Interfaces:**
- Consumes: 전체.
- Produces: 실행 절차 문서(설치, `.env` 채우기, `npm run db:migrate`, `npm run create-admin`, `npm run build`, `npm start`, 백업 대상 = PostgreSQL DB + `runtime/uploads/`).

- [ ] **Step 1:** 사용자에게 내부 PostgreSQL에 이 서비스 전용 DB·계정을 만들어 달라고 요청하고(필요한 SQL 안내), 사용자가 `.env`의 `DATABASE_URL`·`BETTER_AUTH_SECRET`·`ANTHROPIC_API_KEY`를 직접 채운다.
- [ ] **Step 2:** `npm run db:migrate` → 오류 없이 완료. `npm run create-admin -- <아이디> <닉네임>`은 사용자가 터미널에서 직접 실행(비밀번호 입력).
- [ ] **Step 3:** `npm run build && npm start` → `http://localhost:9094/api/health`가 `{ ok: true }`, 같은 사내망의 다른 기기(태블릿)에서 `http://<이 PC 사내 IP>:9094` 접속 확인 (Windows 방화벽 9094 허용 필요 시 사용자에게 안내).
- [ ] **Step 4:** ServerTray(`E:\webServer\ServerTray\servers.json`)에 등록하는 방법 조사: 기존 `Kind` 값(hanja·seupjak·suno·static)이 Node 커스텀 서버를 어떻게 띄우는지 `ServerTray.cs`를 읽고, 등록 방안을 사용자에게 제안한 뒤 승인받으면 등록한다 (ServerTray 코드 수정이 필요하면 별도 작업으로 분리).
- [ ] **Step 5:** 전체 테스트 `npm test && npm run e2e` → 모두 PASS.
- [ ] **Step 6:** 커밋 `docs: runbook and production setup`

**Amendments (사용자 결정 2026-11-27, Step 1·3 대체):**
- DB는 이미 준비됨: 내부 서버 192.168.0.38 `~/mindmap-db/` Docker Compose(PostgreSQL 18, 포트 5433, 앱 PC만 허용, 매일 백업). 설정은 저장소 `deploy/db/`. `.env`의 `DATABASE_URL` 설정 완료, 마이그레이션 적용 완료(테이블 17개). `npm run db:migrate` 스크립트만 추가.
- 외부 접속은 스펙 §8.4: `https://stvision.synology.me:9094` (NAS 역방향 프록시 → 192.168.0.51:9094). `.env`에 `APP_URL=https://stvision.synology.me:9094`, Better Auth `trustedOrigins`/`baseURL`, 프록시 헤더 신뢰(쿠키 Secure). 확인: 외부(LTE)에서 로그인·실시간 편집, 사내에서도 같은 주소로 접속.
- 서버 종료 시 실시간 편집 미저장분을 먼저 저장(SIGINT/SIGTERM → `collab.destroy()` 후 종료) — Task 9 보류 항목.
- `BETTER_AUTH_SECRET`(운영용 무작위값)은 `.env`에 생성해 넣되 출력하지 않는다.
- ServerTray 등록과 운영 서버 상시 실행은 사용자 승인 후.
- **운영 비밀값은 `.env.prod`** (gitignore, Next 자동 로드 대상 아님). 운영 실행은 `npm run start:prod`(ENV_FILE=.env.prod). `.env`에는 운영 값을 두지 않는다 — 개발·테스트 실행이 운영 DB·API 키·공개 포트에 닿지 않게.
- **NAS 뒤 레이트 리밋**: 모든 접속이 192.168.0.10에서 오므로 Better Auth가 클라이언트 IP를 어떻게 정하는지 확인하고, X-Forwarded-For는 NAS(192.168.0.10)에서 온 요청일 때만 신뢰. 한 사람의 로그인 실패가 모두를 막지 않는지 테스트.
- **공개 전 순서**: 전체 브랜치 검토와 보류된 Minor 정리(특히 Host 헤더 리다이렉트, 가입 경쟁 조건, 마지막 관리자 보호 등 인터넷 노출 항목)를 운영 인스턴스 공개 **전에** 끝낸다.
