# 저장소 2단계 (구글 드라이브) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 누구나 자기 구글 드라이브를 연결해 「내 드라이브에서 가져오기 / 내 드라이브에 저장」을 쓰고, 프로젝트 관리자는 프로젝트 저장소를 구글 드라이브로 바꿀 수 있게 한다.

**Architecture:** 구글 연결은 로그인 라이브러리(Better Auth)를 거치지 않고 우리 OAuth 흐름(인가 코드 + PKCE, `drive.file`, offline)으로 받아 새 표 `storage_connection`에 암호화해 둔다. 개인 연결(projectId 없음)과 프로젝트 연결(projectId 있음)은 따로 토큰을 가진다. 1단계의 `stored_file`에 `driver: "google"`과 `connectionId`를 더해, 저장·받기·지우기가 행의 드라이버대로 간다. 구글 HTTP는 `fetch`만 쓰고(새 의존성 없음) 테스트에서는 가짜 fetch를 끼운다. 구글 설정(env)이 없으면 구글 버튼은 모두 숨는다.

**Tech Stack:** Next.js app router, Drizzle/Postgres, Node `crypto`(AES-256-GCM), Google OAuth 2.0 / Drive REST v3 / Google Picker(`https://apis.google.com/js/api.js`), vitest (PGlite), Playwright.

**Spec:** `docs/superpowers/specs/2026-12-15-external-storage-design.md` (승인 2026-12-15) — 5장의 2단계. 1단계 계획: `docs/superpowers/plans/2026-12-15-storage-phase1-our-storage.md`(반영됨).

## Global Constraints

- 구글 권한(scope)은 `https://www.googleapis.com/auth/drive.file` + `openid email` 만. 넓은 `drive`/`drive.readonly`는 쓰지 않는다 (spec 2장 비목표).
- 구글 계정은 로그인 수단이 아니다 (spec 반목표). Better Auth `socialProviders`를 켜지 않는다. (Ruling: spec 4.11은 Better Auth 계정 연결을 말하지만, 프로젝트 연결은 연결한 사람이 없을 때도 토큰을 써야 하고(4.3, 7장 미확인 항목) 로그인 경로를 아예 열지 않는 편이 반목표에 맞다 — 우리 흐름으로 받는다.)
- 토큰·비밀은 `STORAGE_SECRET`(env)로 AES-256-GCM 암호화해 DB에 둔다. 화면·응답·로그에 refresh token을 절대 내보내지 않는다. 브라우저에는 Picker용 짧은 access token만 준다.
- env: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_API_KEY`, `GOOGLE_APP_ID`, `STORAGE_SECRET`. 하나라도 없으면 `googleConfigured() === false` → 구글 관련 버튼·화면 숨김, 라우트는 404 (spec 4.12 (나)).
- 리디렉트 주소: `${APP_URL}/api/storage/google/callback`.
- 새 기능 묶음 `storage`. 거절 문구 `저장소 연결 권한이 없어요. 관리자에게 요청하세요`. 연결(개인·프로젝트)에만 필요하고, 우리 저장소는 누구나 쓴다 (spec 4.12). 프로젝트 연결은 연결한 사람의 묶음으로 판단하고, 잃으면 그 연결은 "끊김" (spec 4.3, 내가 정한 것).
- 프로젝트 저장소를 바꿀 수 있는 사람: `canCreateMapInProject`(manage)와 관리자 (spec 4.3). 연결은 **그 사람의 구글 계정**으로.
- 프로젝트 저장소 폴더: 연결한 사람의 드라이브에 `STVISION 마인드맵/<프로젝트 이름>`. 「내 드라이브에 저장」은 `STVISION 마인드맵/내 회의록` 폴더.
- 연결이 끊긴 프로젝트에 새 파일 올리기 → `AppError("CONFLICT", "저장소 연결이 끊겼어요 — ○○님이 다시 연결하거나 다른 사람이 연결해 주세요")`, 우리 저장소로 몰래 저장하지 않는다 (spec 반목표·4.3). ○○ = 연결한 사람 닉네임.
- 구글에 둔 파일은 우리 용량 한도에 넣지 않는다 (Ruling: 한도는 우리 디스크를 지키는 것).
- 구글 파일 영구 삭제 = 구글 휴지통으로(`trashed: true`) (spec 4.10).
- 「내 드라이브에 저장」은 프로젝트 파일 기록을 만들지 않는다 (spec 4.4).
- 구글 문서·슬라이드·시트는 받을 때 docx·pptx·xlsx로 내보낸다 (spec 4.4). 회의 자료는 그중 docx·pptx만 받아진다(1단계 형식 제한 그대로).
- 저장소를 바꾸면 그 뒤 새 파일만 새 곳으로; 예전 파일은 예전 연결로 계속 받는다. 예전 연결은 지우지 않고 `retired`로 남긴다 (spec 4.3).
- 연결 화면 문구에 밝힐 것: 「녹음은 아직 우리 서버에 보관돼요」, 「노드 이미지는 우리 서버에 남아요」 (spec 4.7·4.8).
- 서버는 사용자가 준 URL로 요청하지 않는다: 구글 고정 주소(`accounts.google.com`, `oauth2.googleapis.com`, `www.googleapis.com`)와 파일 id만 (spec 4.11).

## Review Focus

1. 구글이 refresh token을 거절(사용자가 권한 해제, `invalid_grant`) → 연결은 `broken`, 프로젝트 화면에 끊김 안내, 새 파일은 CONFLICT, 기존 구글 파일 받기는 「파일을 찾을 수 없어요」 대신 끊김 안내 (Task 1·4).
2. OAuth 콜백의 `state` 위조·재사용·만료, 다른 사람 세션으로 콜백 → 연결이 만들어지지 않는다 (Task 2).
3. 개인 연결로 고른 파일 id를 다른 사람이 가져오기 요청 → 자기 연결 토큰으로만 받으므로 남의 파일은 구글이 거절 → 「파일을 가져오지 못했어요」 (Task 3).
4. 구글 파일 크기가 9 MB를 넘거나 크기를 안 알려 줌 → 받는 중 9 MB에서 끊고 「파일이 너무 커요 (최대 9MB)」 (Task 3).
5. 프로젝트를 구글로 바꾼 뒤 우리 저장소로 되돌림 → 구글에 있던 예전 파일도 계속 받힌다 (Task 4).

---

### Task 1: 연결 표, 비밀 상자, 구글 클라이언트

**Files:**
- Create: `src/server/crypto/secretBox.ts`, `src/server/storage/google.ts`, `src/server/storage/connections.ts`
- Modify: `src/server/db/schema.ts` (새 표, `stored_file`에 `connectionId`, driver enum에 `"google"`), 마이그레이션 `0020_storage_connection`, `.env.example`, `docs/RUNBOOK.md`(env 표)
- Test: `tests/unit/secretBox.test.ts`, `tests/services/google-storage.test.ts`

**Interfaces:**
- Produces:
  - `seal(plain: string): string`, `open(sealed: string): string` (`secretBox.ts`) — `v1.<iv b64url>.<tag>.<data>`; 키 = `sha256(STORAGE_SECRET)`; 위조·다른 키 → throw.
  - 표 `storageConnection`: `id`, `provider` enum `["google"]`, `ownerUserId` (→user cascade), `projectId` (→project cascade, null = 개인), `accountEmail`, `refreshToken` (sealed), `accessToken` (sealed, null), `accessExpiresAt`, `folderId` (null), `status` enum `["ok","broken","retired"]`, `createdAt`. 고유: 개인 `(ownerUserId, provider) where projectId is null and status <> 'retired'`, 프로젝트 `(projectId) where status <> 'retired'`.
  - `stored_file.connectionId` (→storage_connection, set null), `driver` enum `["local","google"]`.
  - `google.ts` — 모두 `fetchImpl` 주입 가능(`setGoogleFetch(f)` 테스트용):
    - `googleConfigured(): boolean`
    - `authUrl({ state, codeChallenge }): string` (scope는 Global Constraints, `access_type=offline`, `prompt=consent`, `include_granted_scopes=true`)
    - `exchangeCode(code, codeVerifier): Promise<{ refreshToken; accessToken; expiresIn; email }>`
    - `refreshAccess(refreshToken): Promise<{ accessToken; expiresIn }>` — `invalid_grant`면 `GoogleRevokedError`
    - `revoke(token): Promise<void>`
    - `ensureFolder(token, path: string[]): Promise<string>` (이름으로 찾고 없으면 만듦, `drive.file`로 앱이 만든 폴더)
    - `upload(token, folderId, name, bytes): Promise<{ id; webViewLink }>` (multipart)
    - `download(token, fileId, maxBytes): Promise<{ name; bytes: Uint8Array }>` — 구글 문서류는 export(문서→docx, 슬라이드→pptx, 시트→xlsx, 이름 확장자도 바꿈), 그 밖에는 `alt=media`; `maxBytes`를 넘으면 읽다가 끊고 `AppError("VALIDATION", "파일이 너무 커요 (최대 9MB)")`
    - `openStream(token, fileId): Promise<ReadableStream<Uint8Array>>`, `trash(token, fileId): Promise<void>`
  - `connections.ts`:
    - `accessTokenFor(db, connectionId): Promise<string>` — 만료 60초 전이면 갱신해 저장; `GoogleRevokedError`면 `status = "broken"`으로 바꾸고 `AppError("CONFLICT", brokenMessage(nickname))`
    - `brokenMessage(nickname: string): string` (Global Constraints 문구)
    - `personalConnection(db, userId): Promise<Row | null>`, `projectConnection(db, projectId): Promise<Row | null>` (retired 제외)
- [ ] **Step 1: Failing tests** — secretBox 왕복, 한 글자 바꾸면 throw, 다른 키면 throw. google-storage(가짜 fetch): `authUrl`에 scope·`access_type=offline`·PKCE 포함; `exchangeCode` 결과; `download`가 구글 문서 mime이면 export URL로 docx를 받고 이름이 `.docx`로 끝남; 10 MB 응답은 9 MB에서 VALIDATION; `accessTokenFor`가 만료된 토큰을 갱신해 저장(DB에 평문 없음: 저장값이 `v1.`로 시작); refresh가 `invalid_grant`면 행이 `broken`이 되고 CONFLICT 문구에 연결한 사람 닉네임.
- [ ] **Step 2: Run, expect FAIL** — `npx vitest run tests/unit/secretBox.test.ts tests/services/google-storage.test.ts`
- [ ] **Step 3: Schema + migration** (`npx drizzle-kit generate --name storage_connection`)
- [ ] **Step 4: Implement** `secretBox.ts`, `google.ts`, `connections.ts`; env 문서.
- [ ] **Step 5: Run tests + tsc, expect PASS**
- [ ] **Step 6: Commit** — `feat(storage): storage connections, sealed tokens and a Google Drive client`

### Task 2: 연결하기·끊기 흐름, 「저장소」 기능 묶음, 「내 저장소」

**Files:**
- Create: `src/app/api/storage/google/connect/route.ts` (GET), `src/app/api/storage/google/callback/route.ts` (GET), `src/app/api/storage/connections/[id]/route.ts` (DELETE), `src/app/(app)/settings/StorageSection.tsx`
- Modify: `src/lib/features.ts`, `src/server/authz/features.ts`, `src/server/db/schema.ts` (`user.featStorage`), 마이그레이션 `0021_feat_storage`, `src/server/services/accounts.ts`(묶음 켜고 끄기), 관리자 사용자 화면의 묶음 토글(기존 `search` 토글 옆), `src/app/(app)/settings/page.tsx`, `tests/helpers/fixtures.ts`·`tests/e2e/seed.ts`(묶음 필드)
- Test: `tests/services/storage-connect.test.ts`, 기존 `featurePermissions.test.ts`·`features-client.test.ts` 갱신

**Interfaces:**
- Consumes: Task 1 전부.
- Produces:
  - `FeatureBundle`에 `"storage"`, `Features.storage`, `FEATURE_OFF_MESSAGES.storage` (Global Constraints 문구). 마스터는 켜짐.
  - `startConnect(db, u, purpose: { kind: "personal" } | { kind: "project"; projectId }): Promise<string>` — 권한(묶음, 프로젝트면 manage) 확인 후 state 행(짧은 수명 10분, 한 번만, userId·purpose·codeVerifier 봉인)을 만들고 구글 주소를 돌려준다. state는 새 표가 아니라 `storage_connect_state` 작은 표(id, userId, purpose jsonb, verifier sealed, expiresAt) — 마이그레이션 0020에 함께.
  - `finishConnect(db, u, { state, code }): Promise<{ redirect: string }>` — state가 없거나·만료·다른 사용자·이미 씀 → `AppError("VALIDATION", "연결을 다시 시작해 주세요")`; 성공하면 같은 목적의 기존 ok 연결을 `retired`로 바꾸고 새 연결 저장; 프로젝트면 폴더를 만들어 `folderId`; 돌아갈 곳은 개인 `/settings#storage`, 프로젝트 `/projects/{id}/settings#storage`.
  - `disconnect(db, u, connectionId): Promise<void>` — 개인은 본인, 프로젝트는 manage; 구글 `revoke`(실패해도 진행) 후 `retired`.
  - 「내 저장소」 섹션: 연결 없음 → 「구글 드라이브 연결」(→ `/api/storage/google/connect?purpose=personal`), 있음 → 계정 이메일·상태·「연결 끊기」. 묶음이 없으면 버튼 대신 거절 문구. `googleConfigured()`가 false면 섹션 없음.
- [ ] **Step 1: Failing tests** — 묶음 없는 사용자 `startConnect` → FEATURE_OFF; view 접근뿐인 사람 프로젝트 연결 → FORBIDDEN; `finishConnect`: 정상 → 연결 행(토큰 봉인), 같은 state 두 번 → VALIDATION, 11분 뒤 → VALIDATION, 다른 사용자 → VALIDATION; 두 번 연결하면 앞의 것은 `retired`; `disconnect`가 revoke를 부르고 `retired`; 남의 개인 연결 끊기 → NOT_FOUND. 묶음: `getFeatures`에 `storage`, 마스터 true.
- [ ] **Step 2: Run, expect FAIL**
- [ ] **Step 3: Implement** 서비스·라우트(콜백은 `?error=`면 같은 돌아갈 곳으로 `?storage=denied`)·묶음·화면.
- [ ] **Step 4: Run tests + tsc, expect PASS**
- [ ] **Step 5: Commit** — `feat(storage): connect and disconnect Google Drive; the storage feature bundle`

### Task 3: 내 드라이브에서 가져오기 · 내 드라이브에 저장

**Files:**
- Create: `src/app/api/storage/google/token/route.ts` (GET), `src/app/api/meetings/[id]/materials/import/route.ts` (POST), `src/app/api/maps/[id]/files/import/route.ts` (POST), `src/app/api/meetings/[id]/export/drive/route.ts` (POST), `src/components/storage/DrivePickerButton.tsx`
- Modify: `src/components/meetings/MaterialsPanel.tsx`, `src/components/meetings/ReportPanel.tsx`, `src/components/mindmap/NodeToolbar.tsx` (`AttachmentEditor`), `src/server/storage/google.ts` 사용 서비스는 `src/server/storage/personal.ts`(새 파일)
- Test: `tests/services/storage-personal.test.ts`

**Interfaces:**
- Consumes: Task 1 `download`, `upload`, `ensureFolder`, `accessTokenFor`, `personalConnection`; Task 2 묶음; 1단계 `addMaterial`, `saveAttachment`, `exportMeeting`.
- Produces:
  - `pickerToken(db, u): Promise<{ accessToken; clientId; apiKey; appId }>` — 개인 연결 필수(없으면 `AppError("CONFLICT", "먼저 「내 저장소」에서 구글 드라이브를 연결해 주세요")`), 묶음 필수.
  - `importFromDrive(db, u, fileId): Promise<{ name; bytes }>` — 개인 연결 토큰으로 `download(token, fileId, 9_000_000)`; 구글 오류(403/404) → `AppError("VALIDATION", "파일을 가져오지 못했어요")`. fileId는 `/^[A-Za-z0-9_-]{10,200}$/`가 아니면 VALIDATION.
  - 라우트: materials import `{ fileId }` → `checkMaterialUpload` 먼저 → `importFromDrive` → `addMaterial`(1단계와 같은 처리, 원본은 **프로젝트 저장소**로); maps files import `{ fileId }` → `checkAttachmentUpload` 먼저 → `saveAttachment`; export drive `{ format }` → `exportMeeting` → `upload(token, ensureFolder(["STVISION 마인드맵","내 회의록"]), …)` → `{ webViewLink }` (기록 없음).
  - `DrivePickerButton({ label, onPick(fileId: string, name: string), mimeTypes?: string[] })` — `/api/storage/google/token`을 받아 `api.js`를 한 번만 불러 `google.picker`로 DocsView(한 개 선택) 띄움; 토큰 오류 문구는 그대로 보여 줌; 구글 미설정이면 렌더하지 않음(페이지가 `googleEnabled` prop을 넘김).
  - 화면: 자료 올리기 옆 「내 드라이브에서 가져오기」(md·txt·docx·pptx와 구글 문서·슬라이드만 보이게), 회의록 저장 줄에 「내 드라이브에 저장」(저장되면 「드라이브에서 열기」 링크), 「파일 첨부」 옆 「내 드라이브에서」.
- [ ] **Step 1: Failing tests** (가짜 fetch) — 연결 없는 사용자 `pickerToken` → CONFLICT 문구; materials import가 구글 docx를 받아 자료가 되고 원본은 우리 저장소(프로젝트가 우리 저장소일 때) `stored_file.driver === "local"`; 구글 문서는 docx로 바뀌어 들어감; 12 MB 파일 → 「파일이 너무 커요 (최대 9MB)」; 구글 403 → 「파일을 가져오지 못했어요」; view 접근 사람 import → FORBIDDEN(구글 호출 없음); 이상한 fileId(`../x`) → VALIDATION; export drive가 `내 회의록` 폴더에 올리고 `stored_file`이 늘지 않음.
- [ ] **Step 2: Run, expect FAIL**
- [ ] **Step 3: Implement** 서비스·라우트·버튼·화면.
- [ ] **Step 4: Run tests + tsc, expect PASS**
- [ ] **Step 5: Commit** — `feat(storage): import from and save to my Google Drive`

### Task 4: 프로젝트 저장소를 구글 드라이브로

**Files:**
- Create: `src/components/projects/StorageCard.tsx`, `src/app/api/projects/[id]/storage/route.ts` (GET 상태, DELETE = 우리 저장소로 되돌리기)
- Modify: `src/server/storage/files.ts` (`saveFile`·`openFile`·`removeFile`·`removeFilesWhere`·`projectUsage` 드라이버 분기), `src/server/storage/attachments.ts`(바뀐 것 없으면 그대로), `src/app/(app)/projects/[projectId]/settings/page.tsx`, 프로젝트 화면 머리(연결 상태 한 줄)
- Test: `tests/services/storage-project-google.test.ts`

**Interfaces:**
- Consumes: Task 1·2 전부, 1단계 `files.ts`.
- Produces:
  - `saveFile` — 프로젝트의 `projectConnection`이 있으면: 상태 ok + 연결한 사람이 `storage` 묶음 보유 → `upload(token, folderId, name, bytes)` 후 행 `{ driver: "google", ref: <drive file id>, connectionId }`(용량 확인 없음); broken 또는 묶음 잃음 → CONFLICT `brokenMessage`. 연결 없으면 1단계 그대로(local).
  - `openFile` — google 행은 `accessTokenFor(connectionId)` → `openStream`; 연결이 broken/retired여도 토큰이 살아 있으면 받기, 토큰이 죽었으면 CONFLICT `brokenMessage`.
  - `removeFile`/`removeFilesWhere` — google 행은 `trash`(실패는 warn, 행은 지움).
  - `projectUsage` — `driver = 'local'`만 센다.
  - `projectStorage(db, u, projectId): Promise<{ kind: "local" } | { kind: "google"; email; ownerNickname; status: "ok" | "broken"; canManage }>`; `switchToLocalStorage(db, u, projectId)` — manage만, 연결을 `retired`로(구글 권한은 건드리지 않음 — 예전 파일 받기용).
  - 「저장소」 카드(프로젝트 설정, `#storage`): 지금 저장소, 연결한 사람·계정, 끊김이면 안내와 「다시 연결」, manage에게 「구글 드라이브로 바꾸기」/「우리 저장소로 되돌리기」; 문구 「바꾼 뒤에 올리는 파일부터 새 저장소에 저장돼요」, 「녹음은 아직 우리 서버에 보관돼요」, 「노드 이미지는 우리 서버에 남아요」. 개인 프로젝트에도 카드를 보인다(개인 프로젝트도 저장소를 바꿀 수 있음).
- [ ] **Step 1: Failing tests** (가짜 fetch) — 구글 프로젝트에 자료 저장 → 구글 업로드 호출, 행 driver google, 우리 용량 0; 받기 → 구글 스트림; 지우기 → trash 호출; 연결한 사람 묶음 해제 → 새 자료 CONFLICT(닉네임 포함), 우리 디스크에 아무것도 안 생김; refresh `invalid_grant` → 연결 broken, 새 파일 CONFLICT; 「우리 저장소로 되돌리기」 뒤 새 파일은 local, 예전 구글 파일은 여전히 받힘(Review Focus 5); view 접근 `switchToLocalStorage` → FORBIDDEN.
- [ ] **Step 2: Run, expect FAIL**
- [ ] **Step 3: Implement** 분기 → 상태·되돌리기 → 카드·머리 한 줄.
- [ ] **Step 4: Run all unit tests + tsc + e2e(`storage-phase1`, `editor`, `admin`, nobuild config, `--project=desktop`), expect PASS** — e2e는 구글 미설정 환경이라 구글 버튼이 보이지 않는 것까지 확인: `storage-phase1.spec.ts`에 「내 드라이브에서 가져오기」가 없음을 한 줄 추가.
- [ ] **Step 5: Commit** — `feat(storage): a project's storage can be Google Drive`

## 사용자가 할 일 (코드 밖, 반영 전에 알림)

- 구글 클라우드 프로젝트: Drive API·Picker API 켜기, OAuth 동의 화면(외부, `drive.file`), OAuth 클라이언트(웹, 리디렉트 `https://mindmap.stvision.net/api/storage/google/callback`), API 키(HTTP 리퍼러 `https://mindmap.stvision.net/*`로 제한), 프로젝트 번호 = `GOOGLE_APP_ID`.
- 값들과 `STORAGE_SECRET`(긴 무작위 문자열)을 운영 `.env.prod`에 넣기 — 사용자가 직접. 넣기 전까지 운영에서는 구글 버튼이 보이지 않는다.
- 브랜드 확인 신청(spec 6장). 확인 전에는 테스트 사용자로 등록한 계정만 연결된다.
