# 저장소 1단계 (파일 기록 + 우리 저장소) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 아무것도 연결하지 않아도 회의 자료 원본·회의록·녹음·노드 첨부를 우리 서버에 두고 받을 수 있게 한다.

**Architecture:** 새 표 `stored_file`이 모든 파일을 기록하고, 실제 바이트는 저장소 드라이버가 다룬다. 1단계 드라이버는 `local`(서버 디스크) 하나다. 내려받기는 모두 `GET /api/files/{id}`를 거쳐 우리 사이트 권한으로 허락한다. 녹음은 1단계에서 지금 자리(회의 폴더의 `audio.wav`)에 두고 받기 경로만 더한다(표에 넣지 않음 — 5단계에서 옮김).

**Tech Stack:** Next.js app router, Drizzle/Postgres (`npx drizzle-kit generate --name X`), Yjs node maps, vitest (PGlite via `tests/helpers/testDb.ts`), Playwright.

**Spec:** `docs/superpowers/specs/2026-12-15-external-storage-design.md` (승인 2026-12-15). 이 계획은 5장의 1단계만 한다.

## Global Constraints

- 용량 한도에 드는 것: 회의 자료 원본·회의록·노드 첨부. 녹음과 노드 이미지는 넣지 않는다 (spec 4.12).
- 한도 초과 문구 (1단계): `저장 공간이 가득 찼어요 — 관리자에게 늘려 달라고 하세요`. 뒷부분 "하거나 자기 저장소를 연결하세요"는 2단계에서 붙인다 (Ruling: 1단계에는 연결할 저장소가 없어 문구가 거짓이 된다).
- 프로젝트당 한도 설정 키 `storage.projectQuotaBytes`, 기본 1 GiB(1_073_741_824), 관리자 설정 범위 100 MiB–100 GiB.
- 회의 자료 제한은 그대로: 9 MB, 회의당 10개, md·txt·docx·pptx. 노드 첨부 한 파일 최대 9 MB(프록시 버퍼 10 MB 때문, `materials.ts:20-21`과 같은 이유), 형식 제한 없음.
- 내려받기 권한: 회의 자료·회의록 = 그 회의 view 접근(`getMeetingAccess`); 노드 첨부 = 그 맵 view 권한. 지운 회의·휴지통 맵의 파일은 그 회의·맵을 볼 수 없는 사람에게 404.
- 내려받기 응답 헤더는 `export/route.ts`와 같게: `contentDisposition(name)`, `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`. 첨부는 언제나 `Content-Type: application/octet-stream`(브라우저가 열어 실행하지 않게).
- 노드 첨부 정리: 맵의 어떤 노드도 30일 넘게 가리키지 않은 첨부는 지운다 (spec 4.10).
- 파일 저장 폴더: `FILE_DIR`, 기본 `runtime/files` (gitignored 아래). 디스크 이름은 `<projectId>/<32 hex>`; 원래 이름은 표에만.
- `ai.ts`, `map-writer.ts`, `map-complete.ts`는 Next 라우트·컴포넌트에서 닿지 않는다 (`tests/unit/meeting-map-graph.test.ts`).
- 문구는 쉬운 한국어, 기존 화면 말투(…해요).

## Review Focus

1. 같은 프로젝트에 동시에 올리기 → 한도를 넘지 않는다 (Task 1, 프로젝트 행 잠금 테스트).
2. `stored_file.ref`나 요청 id로 폴더 밖 경로 접근(`..`, 절대경로) → 거절 (Task 1 드라이버 테스트).
3. 휴지통에 간 맵의 첨부, 지운 회의의 자료를 링크로 직접 받기 → 404 (Task 1·4 테스트).
4. 회의 자료 행을 지웠는데 디스크 파일 지우기가 실패 → 자료는 지워지고 실패는 기록되며 다음 정리에서 다시 지운다 (Task 2 테스트).
5. 한글·공백·따옴표가 든 파일 이름 → 받을 때 이름이 그대로 (Task 1 라우트 테스트).

---

### Task 1: 파일 기록 표, 우리 저장소 드라이버, 받기 경로, 용량 한도

**Files:**
- Create: `src/server/storage/local.ts`, `src/server/storage/files.ts`, `src/app/api/files/[id]/route.ts`
- Modify: `src/server/db/schema.ts` (새 표), `drizzle/0018_stored_file.sql` (+meta, generate), `src/server/services/settings.ts` (키·기본값), `src/app/(app)/admin/settings/page.tsx` (한도 입력)
- Test: `tests/services/stored-files.test.ts`, `tests/unit/storage-local.test.ts`

**Interfaces:**
- Produces:
  - 표 `storedFile` (`stored_file`): `id`, `projectId` (→project, cascade), `kind` enum `"material" | "minutes" | "attachment"`, `meetingId` (→meeting, cascade, null 가능), `mapId` (→map, cascade, null 가능), `name`, `size` (bigint number), `driver` enum `"local"`, `ref` text, `uploadedBy` (→user, set null), `createdAt`, `orphanSince` timestamp null (첨부 정리용). 인덱스 `(projectId)`, `(meetingId)`, `(mapId)`.
  - `local.ts`: `localPut(ref: string, bytes: Uint8Array): Promise<void>`, `localOpen(ref: string): Promise<ReadableStream<Uint8Array> | null>`, `localRemove(ref: string): Promise<void>` (없으면 조용히 통과), `newRef(projectId: string): string`, `fileRoot(): string`. `ref`가 `/^[A-Za-z0-9_-]{1,64}\/[a-f0-9]{32}$/`가 아니면 throw.
  - `files.ts`:
    - `saveFile(db, input: { projectId; kind; meetingId?; mapId?; name; bytes: Uint8Array; uploadedBy: string | null }): Promise<StoredFileDto>` — 프로젝트 행을 `FOR UPDATE`로 잠그고 사용량+크기가 한도를 넘으면 `AppError("VALIDATION", QUOTA_FULL_MESSAGE)`. 디스크에 먼저 쓰고 행을 넣는다; 행 넣기가 실패하면 디스크 파일을 지운다.
    - `openFile(db, u: SessionUser, fileId): Promise<{ name; size; stream }>` — 접근 확인(Global Constraints) 후 스트림. 없거나 볼 수 없으면 `AppError("NOT_FOUND", "파일을 찾을 수 없어요")`.
    - `removeFile(db, fileId): Promise<void>` — 행을 지우고 디스크 파일을 지운다; 디스크 실패는 `console.warn`만.
    - `removeFilesWhere(db, where: { meetingId } | { mapId }): Promise<void>`.
    - `projectUsage(db, projectId): Promise<number>`, `projectQuota(db): Promise<number>`.
    - `QUOTA_FULL_MESSAGE`, `StoredFileDto = { id; name; size; kind; createdAt: string }`.
  - `GET /api/files/{id}` → `openFile` 스트림, 헤더는 Global Constraints.

- [ ] **Step 1: Write the failing tests**
  - `storage-local.test.ts`: `localPut`/`localOpen` 왕복; `ref` `"../x"`, `"a/../../b"`, `"C:/x"`, 32 hex가 아닌 이름은 throw; 없는 ref `localOpen` → null; `localRemove` 두 번 → 오류 없음.
  - `stored-files.test.ts`:
    - `saveFile` 후 `openFile`(그 회의 view 접근이 있는 구성원) 바이트 같음; 비구성원 → NOT_FOUND.
    - 한도 1000으로 설정, 600 저장 후 600 → `QUOTA_FULL_MESSAGE`; 동시에 600 두 개 `Promise.allSettled` → 하나만 성공.
    - 회의를 `deletedAt`으로 숨기면 그 회의 자료 파일 `openFile` → NOT_FOUND; 맵을 휴지통에 넣으면 그 맵 첨부 → NOT_FOUND.
    - `removeFilesWhere({ meetingId })` 후 행·디스크 모두 없음.
  - 라우트 테스트(같은 파일, 라우트 handler 직접 호출 패턴은 기존 `tests/services/*`를 따름): 이름 `회의 "최종" 자료.docx` → `Content-Disposition`에 그 이름(RFC 5987), `Content-Type: application/octet-stream`(첨부), `Cache-Control: private, no-store`.
- [ ] **Step 2: Run, expect FAIL** — `npx vitest run tests/unit/storage-local.test.ts tests/services/stored-files.test.ts`
- [ ] **Step 3: Schema + migration** — 표 추가 후 `npx drizzle-kit generate --name stored_file` (0018).
- [ ] **Step 4: Implement `local.ts`, `files.ts`, route, setting** — `fileRoot()`는 `uploadRoot()`(`src/server/uploads/images.ts`) 모양을 따른다. 한도 키는 `settings.ts`의 `getSetting` 패턴으로 `getProjectQuota`를 더하고, 관리자 설정 화면에 「프로젝트당 저장 공간」(GB 단위 입력, 범위 검사)을 기존 항목 모양대로 더한다.
- [ ] **Step 5: Run, expect PASS**, then `npx tsc --noEmit -p .`
- [ ] **Step 6: Commit** — `feat(storage): stored_file records, local driver, /api/files download and project quota`

### Task 2: 회의 자료 원본 보관과 「원본 받기」

**Files:**
- Modify: `src/server/db/schema.ts` (`meetingMaterial.fileId` → stored_file, set null, null 가능; 위 주석을 "원본은 stored_file에" 로 고침), 마이그레이션 `0019_material_file`, `src/server/meetings/materials.ts` (`addMaterial`, `deleteMaterial`, `toDto`), `src/server/meetings/service.ts` (`deleteMeeting`의 바로 지우는 경로), `src/server/services/maps.ts:515-548` (`purgeMap`), `src/components/meetings/MaterialsPanel.tsx`
- Test: `tests/services/meeting-materials.test.ts`(있으면 그 파일에, 없으면 새로)

**Interfaces:**
- Consumes: Task 1의 `saveFile`, `removeFile`, `removeFilesWhere`, `QUOTA_FULL_MESSAGE`.
- Produces: `MaterialDto`에 `fileId: string | null` (예전 자료는 null).

- [ ] **Step 1: Failing tests**
  - `addMaterial` 후 `listMaterials`의 `fileId`가 있고 `openFile`로 받은 바이트 = 올린 바이트.
  - 변환 실패(지원 안 하는 형식)면 파일 행이 생기지 않는다.
  - 한도가 가득이면 `QUOTA_FULL_MESSAGE`, 자료 행도 생기지 않는다.
  - `deleteMaterial` 후 그 파일 행 없음; 디스크 지우기가 throw해도 `deleteMaterial`은 성공(Review Focus 4: `localRemove`를 vi.spyOn으로 실패시킴).
  - `deleteMeeting`(맵 없이 숨기는 경로)과 `purgeMap` 뒤 그 회의의 `stored_file` 행이 없다.
- [ ] **Step 2: Run, expect FAIL**
- [ ] **Step 3: Implement** — `addMaterial`: 변환과 글자 수 검사를 통과한 뒤, 트랜잭션 밖에서 `saveFile`(kind `material`, meetingId, projectId는 회의의 프로젝트), 그다음 자료 행에 `fileId`; 자료 행 트랜잭션이 실패하면 `removeFile`. `deleteMaterial`: 행을 지운 뒤 `fileId`가 있으면 `removeFile`. `deleteMeeting`·`purgeMap`: `removeMeetingFiles`를 부르는 곳 옆에서 `removeFilesWhere({ meetingId })`.
- [ ] **Step 4: UI** — `MaterialsPanel` 각 자료 줄에 `fileId`가 있으면 「원본 받기」 링크(`/api/files/{fileId}`, `download` 속성). 한도 오류는 기존 오류 줄에 그대로 보인다.
- [ ] **Step 5: Run tests + tsc, expect PASS**
- [ ] **Step 6: Commit** — `feat(meetings): keep material originals in our storage and let people download them`

### Task 3: 회의록 「프로젝트 저장소에 저장」과 「녹음 받기」

**Files:**
- Create: `src/app/api/meetings/[id]/export/save/route.ts`, `src/app/api/meetings/[id]/recording/route.ts`
- Modify: `src/server/meetings/report-export.ts` (저장 함수), `src/server/meetings/files.ts` (녹음 스트림), 회의 화면의 내보내기 부분(`src/components/meetings/` 안 export 버튼이 있는 컴포넌트)과 회의 페이지 데이터(저장된 회의록 목록)
- Test: `tests/services/meeting-minutes-save.test.ts`

**Interfaces:**
- Consumes: `exportMeeting(db, u, id, format)` (`report-export.ts`), Task 1 `saveFile`, `StoredFileDto`, `removeFile`.
- Produces:
  - `saveMinutes(db, u, meetingId, format: ReportFormat): Promise<StoredFileDto>` — manage 접근 필요; `exportMeeting` 결과를 kind `minutes`로 저장.
  - `listMinutes(db, meetingId): Promise<StoredFileDto[]>` 최신순.
  - `deleteMinutes(db, u, meetingId, fileId): Promise<void>` — manage 접근.
  - `POST /api/meetings/{id}/export/save` body `{ format }` → `{ file }`; `DELETE` 같은 경로 `?file=` 는 넣지 않고 `DELETE /api/files/{id}`로 통일: `files/[id]/route.ts`에 `DELETE` 추가(minutes만 지울 수 있고 manage 접근 필요; material은 자료 경로로, attachment는 정리 작업이 지우므로 둘 다 거절).
  - `openRecording(id): Promise<{ stream; size } | null>` (`files.ts`, 회의 폴더 `audio.wav`); `GET /api/meetings/{id}/recording` view 접근, 이름 `<회의 제목>.wav`, `Content-Type: audio/wav`.
- [ ] **Step 1: Failing tests** — `saveMinutes` docx 후 `listMinutes`에 1개, `openFile` 바이트가 `exportMeeting` 바이트와 같음; view 접근뿐인 사람 `saveMinutes` → FORBIDDEN; 한도 가득 → `QUOTA_FULL_MESSAGE`; `DELETE /api/files/{id}` minutes는 manage만, material id는 거절; 녹음이 없는 회의 `GET recording` → 404 「녹음 파일을 찾을 수 없어요」.
- [ ] **Step 2: Run, expect FAIL**
- [ ] **Step 3: Implement** server + routes.
- [ ] **Step 4: UI** — 내보내기 형식 메뉴 옆 「프로젝트에 저장」(manage만); 회의 화면에 「저장된 회의록」 목록(이름·날짜·받기·지우기); 녹음이 있으면 「녹음 받기」.
- [ ] **Step 5: Run tests + tsc, expect PASS**
- [ ] **Step 6: Commit** — `feat(meetings): save minutes to the project storage; download the recording`

### Task 4: 맵 노드 첨부

**Files:**
- Create: `src/app/api/maps/[id]/files/route.ts` (PUT 올리기), `src/server/storage/attachments.ts` (정리 작업)
- Modify: `src/lib/mindmap/doc.ts` (새 키 `file`), 노드 쓰기·스탬프·내보내기·MCP — 커밋 `3781d83`(`path` 키 추가)이 건드린 곳을 같은 방식으로; `src/components/mindmap/NodeToolbar.tsx`(「링크」 칸에 「파일 첨부」), `src/components/mindmap/MindNode.tsx`(첨부 표시), `src/server/services/maps.ts` (`purgeMap`), 정리 작업을 `server.ts`에서 `sweepUploadLeftovers`가 도는 같은 타이머에 건다
- Test: `tests/services/node-attachments.test.ts`, `tests/unit/doc-file-key.test.ts`, `tests/e2e/storage-phase1.spec.ts`

**Interfaces:**
- Consumes: Task 1 `saveFile`, `removeFile`, `removeFilesWhere`, `/api/files/{id}`.
- Produces:
  - `NodeData.file: { id: string; name: string; size: number } | null` — 새 노드에 없음(null로 읽음, `path`처럼 `CreatedNode`에서 뺌). 읽을 때 `id`가 uuid 모양이 아니면 null. `STAMPED_KEYS`에 넣는다(사람 첨부는 내용).
  - `PUT /api/maps/{id}/files?name=` raw bytes(9 MB, `readBodyLimited` 재사용) → `{ file: { id, name, size } }`; 맵 edit 권한 필요; kind `attachment`, `mapId`.
  - `sweepOrphanAttachments(db, readNodes: (mapId) => Promise<NodeData[]>, now = new Date()): Promise<void>` — 첨부 행마다 그 맵 노드 중 `file.id`가 같은 게 있으면 `orphanSince = null`, 없으면 비어 있을 때 `now`로, 30일 지난 것은 `removeFile`.
- [ ] **Step 1: Failing tests**
  - `doc-file-key`: `file`이 없는 노드 → null; 잘못된 모양 → null; 쓰고 읽기 왕복.
  - `node-attachments`: 편집자 PUT → 받기 됨; 보기 전용 사람 PUT → FORBIDDEN; 다른 프로젝트 맵의 보기 권한 없는 사람이 `/api/files/{id}` → NOT_FOUND; `purgeMap` 후 행 없음; 정리: 가리키는 노드 없음 → `orphanSince` 설정, 29일 뒤 → 남음, 31일 뒤 → 지워짐, 그 사이 다시 가리키면 `orphanSince` null.
  - 내보내기(md 하나만 대표로): 첨부 노드에 파일 이름이 보인다.
- [ ] **Step 2: Run, expect FAIL**
- [ ] **Step 3: Implement** doc 키 → 라우트 → 정리 작업 → `purgeMap`.
- [ ] **Step 4: UI** — 「링크」 칸: 「파일 첨부」 버튼(파일 고르기 → PUT → 노드 `file` 설정), 첨부가 있으면 이름·크기와 「첨부 빼기」(노드 키만 null; 파일은 정리 작업이 30일 뒤 지움). 노드 위에는 `path`처럼 작은 클립 표시, 누르면 `/api/files/{id}`로 받기.
- [ ] **Step 5: e2e** `storage-phase1.spec.ts` (desktop): 회의에 자료 올리기 → 「원본 받기」로 받은 파일 크기 같음; 노드에 파일 첨부 → 클립 표시 → 받기.
- [ ] **Step 6: Run unit/service + tsc + e2e (nobuild config, `--project=desktop`), expect PASS**
- [ ] **Step 7: Commit** — `feat(map): node file attachments stored in our storage, with a 30-day orphan sweep`
