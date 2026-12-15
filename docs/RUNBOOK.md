# 마인드맵 서비스 운영 안내 (RUNBOOK)

이 문서는 운영 인스턴스를 띄우고, 멈추고, 백업·복구·업데이트하고, 문제가 생겼을 때 확인하는 절차를 정리한다.
비밀값(비밀번호·키)은 이 문서에 적지 않는다. 키 **이름**만 적는다.

---

## 1. 구성

```
[인터넷 / 사내 기기]
      │ https://stvision.synology.me:9094
      ▼
공유기 (외부 9094 → NAS)
      ▼
시놀로지 NAS 192.168.0.10
  DSM 역방향 프록시 (nginx) — HTTPS 종료, Let's Encrypt 인증서(자동 갱신)
  X-Forwarded-For / X-Forwarded-Proto, WebSocket(Upgrade/Connection) 헤더 전달
      │ HTTP
      ▼
앱 PC 192.168.0.51:9094  (이 PC, Windows)
  start-prod.cmd  →  node --import tsx server.ts (Next 16 + 실시간 편집 /collab)
  Windows 방화벽: 9094는 192.168.0.10(NAS)에서 오는 접속만 허용
  업로드 이미지: E:\webServer\StvisionMindmap\runtime\uploads\
      │ PostgreSQL (사내망)
      ▼
내부 서버 192.168.0.38  ~/mindmap-db/ (Docker Compose, PostgreSQL 18, 포트 5433)
  앱 PC만 접속 허용(pg_hba), 매일 03:00 덤프 → ~/mindmap-db/backups/ (14일 보관)
  설정 원본: 저장소 deploy/db/
```

- 사내에서도 **같은 주소** `https://stvision.synology.me:9094`로 접속한다 (쿠키가 https 주소 기준이라 `http://192.168.0.51:9094`로는 로그인이 유지되지 않는다).
- 클라이언트 IP: 앱은 TCP로 직접 붙은 상대가 `TRUSTED_PROXY_IPS`(기본 `192.168.0.10`)일 때만 `X-Forwarded-For`를 믿고, 그 외에는 소켓 주소를 쓴다. 로그인 시도 제한(Better Auth 레이트 리밋)은 이 주소 기준이라 한 사람의 로그인 실패가 다른 사람을 막지 않는다.
- 인증: Better Auth `baseURL`·신뢰 출처 = `APP_URL`. `APP_URL`이 https이면 쿠키는 `Secure`(`__Secure-` 접두사). 로그인 후 이동(리다이렉트)도 `APP_URL` 기준이며 요청의 Host 헤더는 쓰지 않는다.

## 2. 설정 파일과 키 (값은 적지 않음)

| 파일 | 용도 | Git |
|---|---|---|
| `.env.prod` | **운영** 비밀값. `start-prod.cmd`·`db:migrate:prod`·`create-admin:prod`가 `ENV_FILE=.env.prod`로 읽는다 (스크립트가 직접 지정하므로 셸에 `ENV_FILE`을 남기지 않는다) | 제외 |
| `.env` | 개발용(있다면). 운영 값을 두지 않는다 — 개발·테스트가 운영 DB에 닿지 않게 | 제외 |
| `.env.e2e` | e2e 테스트 전용(임시 DB, 가짜 AI) | 포함 |

`.env.prod` 키:

| 키 | 필수 | 내용 |
|---|---|---|
| `DATABASE_URL` | 예 | `postgres://mindmap:…@192.168.0.38:5433/mindmap` |
| `BETTER_AUTH_SECRET` | 예 | 운영용 무작위값(32자 이상). 바꾸면 모든 로그인·실시간 토큰이 무효 |
| `APP_URL` | 예 | `https://stvision.synology.me:9094` (끝에 `/` 없이) |
| `PORT` | 아니오 | 기본 9094 |
| `ANTHROPIC_API_KEY` | 아니오 | 없으면 AI 요청은 모두 "AI가 아직 설정되지 않았어요"(AI_UNAVAILABLE)로 거절된다. CLI 대체(관리자 지정 1인)는 **크레딧 소진 상태로 표시됐을 때만** 동작하며, 키가 없으면 그 상태가 자동으로 생기지 않는다(10장) |
| `TRUSTED_PROXY_IPS` | 아니오 | 쉼표 구분. 기본 `192.168.0.10`. NAS IP가 바뀌면 함께 바꾼다 |
| `HOSTNAME_BIND` | 아니오 | 기본 `0.0.0.0` |
| `UPLOAD_DIR` | 아니오 | 기본 `runtime/uploads` |
| `GOOGLE_CLIENT_ID` · `GOOGLE_CLIENT_SECRET` · `GOOGLE_API_KEY` · `GOOGLE_APP_ID` | 아니오 | 구글 드라이브 저장소. 넷 다 있어야 구글 버튼이 보인다. 리디렉트 주소 `<APP_URL>/api/storage/google/callback` |
| `STORAGE_SECRET` | 구글 쓸 때 | 저장소 토큰 암호화 키(긴 무작위 문자열). 바꾸면 모든 저장소 연결이 끊긴다 |
| `FILE_DIR` | 아니오 | 회의 자료 원본·저장한 회의록·노드 첨부. 기본 `runtime/files`. 백업은 6장 |
| `CLAUDE_CLI_PATH` | 아니오 | `claude.exe` 위치(PATH에서 못 찾을 때) |
| `AUTH_RATE_LIMIT` | 아니오 | 운영에서는 **넣지 않는다** (`off`는 e2e 전용 — 로그인·가입 제한을 모두 끈다) |
| `AUTH_SIGNIN_MAX` / `AUTH_SIGNIN_WINDOW_MIN` | 아니오 | 로그인 시도 제한. 기본 클라이언트 IP당 **15분에 10회**(성공 포함). 사내 여러 명이 같은 공인 IP로 보이면(공유기 헤어핀 NAT) 올린다 |
| `SIGNUP_RATE_LIMIT_MAX` / `SIGNUP_RATE_LIMIT_WINDOW_MIN` | 아니오 | 가입 신청 제한. 기본 IP당 **60분에 5회**. 넘으면 429 "가입 신청이 너무 많습니다" |
| `SIGNUP_PENDING_MAX` | 아니오 | 승인 대기 계정이 이 수(기본 **50**) 이상이면 초대 없는 새 가입 신청을 받지 않는다. 대기 계정을 승인·정리하면 다시 열린다. 초대 링크 가입은 영향 없음 |
| `AI_FAKE` | 아니오 | 운영에서는 **넣지 않는다** (테스트 전용) |
| `MEETINGS_ENABLED` | 아니오 | 회의록 기능. **`1`일 때만 켜진다.** 14장 체크리스트를 마치기 전에는 넣지 않거나 `0`으로 둔다(꺼져 있으면 회의 화면·API는 404, `/meeting-audio` 연결은 거절) |
| `STT_URL` | 아니오 | STT 서비스 주소. 기본 `http://127.0.0.1:9095`(같은 PC). 바꿀 일이 없으면 넣지 않는다 |
| `STT_SECRET` | 회의록을 켤 때 예 | 웹 서버와 STT 서비스가 공유하는 비밀값. 웹 서버가 `X-STT-Key` 헤더로 보내고, STT 서비스는 이 값이 설정돼 있으면 헤더 없는 요청을 거절한다. **두 프로세스에 같은 값**(13장). 영문·숫자만(예: 64자리 16진수) |
| `MEETING_DIR` | 아니오 | 녹음·조각·업로드 저장 폴더. 기본 `runtime/meetings`(앱 폴더 기준). 디스크 여유와 백업은 13장 |
| `FFMPEG_PATH` | 아니오 | `ffmpeg.exe` 전체 경로(PATH에서 못 찾을 때). 웹 서버(업로드 변환·녹음 합치기)와 STT 서비스가 함께 쓴다 |
| `STT_FAKE` / `MEETING_INTERIM_SEC` | 아니오 | 운영에서는 **넣지 않는다** (e2e 전용. `STT_FAKE=1`은 가짜 STT를 쓰고 회의록도 켠다) |
| `SMTP_HOST` / `MAIL_FROM` | 아니오 | 이메일 알림. **둘 다 있을 때만 켜진다**(없으면 메일 기능 전체가 꺼지고 관리자 화면에 「메일 꺼짐」). 15장 |
| `SMTP_PORT` / `SMTP_SECURE` | 아니오 | 기본 587(STARTTLS). 465(바로 TLS)를 쓰면 `SMTP_SECURE=1` |
| `SMTP_USER` / `SMTP_PASS` | 아니오 | 메일 계정. 비밀번호는 로그·화면에 찍히지 않는다 |
| `MAIL_FAKE` | 아니오 | 운영에서는 **넣지 않는다** (개발·테스트 전용. `1`이면 메일을 켜지만 실제로는 보내지 않는다. `NODE_ENV=production`이거나 `SMTP_HOST`·`MAIL_FROM`이 있으면 무시되고, 켜져 있으면 관리자 화면에 「메일 시험 모드 (실제로 보내지 않음)」) |

키 목록만 확인(값 숨김): Git Bash에서 `sed 's/=.*/=…/' .env.prod`

운영 모드(`NODE_ENV=production`)에서 `APP_URL`·`BETTER_AUTH_SECRET`·`DATABASE_URL` 중 하나라도 비면 서버는 시작하지 않고 빠진 키 이름을 출력한다.

## 3. 최초 설치

PowerShell에서는 실행 정책 때문에 `npm`(npm.ps1)이 막힐 수 있다 → **`npm.cmd`** 를 쓴다.

```powershell
cd E:\webServer\StvisionMindmap
npm.cmd ci
npm.cmd run db:migrate:prod      # .env.prod의 DB에 적용. 이미 적용됐으면 아무것도 하지 않음
npm.cmd run build
```

### 첫 관리자 만들기

비밀번호는 터미널에서 직접 입력한다(화면에 표시되지 않음, 8자 이상).

```powershell
npm.cmd run create-admin:prod -- hoons hoons
```

- `*:prod` 스크립트가 `ENV_FILE=.env.prod`를 그 명령에만 지정한다. 셸에 `$env:ENV_FILE`을 직접 설정하지 않는다(이후 개발·테스트 명령이 운영 DB에 닿을 수 있다). 예전에 설정했다면 `Remove-Item Env:ENV_FILE`.
- 관리자는 `/admin/users`에서 가입 승인·정지·비밀번호 초기화를 한다.

## 4. 시작·종료

```powershell
cd E:\webServer\StvisionMindmap
.\start-prod.cmd
```

(탐색기에서 `start-prod.cmd`를 더블클릭해도 된다. `npm run start:prod`도 같은 파일을 부르지만 npm이 중간에 끼므로 권장하지 않는다.)

- 확인: 이 PC에서 `http://localhost:9094/api/health` → `{"ok":true,"stt":false}`(`stt`는 회의록을 켰을 때만 STT 서비스 응답 여부, 13장), 외부(LTE)에서 `https://stvision.synology.me:9094` 로그인·실시간 편집.
- `start-prod.cmd`는 `NODE_ENV=production`, `ENV_FILE=.env.prod`를 설정하고 `node --import tsx server.ts`를 npm·cross-env 없이 직접 실행한다. cross-env는 Ctrl+C 때 자식 서버를 강제 종료(TerminateProcess)해 저장 절차가 실행되지 않으므로 운영 시작 경로에서 뺐다. 이 창의 Ctrl+C·Ctrl+Break·창 닫기가 서버 프로세스에 직접 전달된다.
- 시작 로그에 `> trusted proxies (...): 192.168.0.10`이 찍힌다. `WARNING: ignored invalid TRUSTED_PROXY_IPS entries`가 보이면 `.env.prod`의 값을 IP 주소만으로 고친다(호스트 이름·CIDR 불가).
- **종료는 `start-prod.cmd`를 실행한 그 창에서 Ctrl+C (또는 Ctrl+Break)** — `> shutdown complete`가 보여야 정상이다. 서버는 새 접속을 받지 않고, 실시간 편집 중 아직 저장되지 않은 내용(최대 약 2~10초분)을 DB에 저장한 뒤 DB 연결을 닫고 `> shutdown complete`를 출력하고 끝난다. 8초 안에 끝나지 않으면 강제 종료한다(종료 코드 1, 로그에 `forcing exit`).
- 콘솔 **창 닫기(X)** 도 같은 저장 절차를 시도한다(SIGHUP). 다만 Windows가 약 10초 뒤 프로세스를 강제로 끝내므로 Ctrl+C가 더 안전하다.
- 작업 관리자 "작업 끝내기"·`taskkill /F`는 신호 없이 즉시 죽이므로 저장 대기분을 잃을 수 있다.

**운영 PC의 기본 실행 방식 (2026-12-02부터): 「서버 관리」 트레이 (ServerTray)**
- `E:\webServer\ServerTray\ServerTray.exe`(작업 스케줄러 `STvision-ServerTray`, **로그인할 때** `--autostart`로 실행)가 다른 웹 서버들과 함께 `마인드맵 STT`(9095)와 `마인드맵`(9094)을 창 없이 띄운다. `servers.json` 순서대로 켜므로 STT가 먼저다. 켤 때 최대 180초까지 health를 기다린다.
- 트레이 아이콘 → `마인드맵` → 켜기/끄기, 또는 명령으로 `E:\webServer\ServerTray\ServerTray.exe --control stop mindmap` (`start`, `stt`도 같은 형식).
- 트레이가 끌 때는 서버의 표준 입력을 닫는다. 서버는 `SHUTDOWN_ON_STDIN_END=1`(트레이만 설정)일 때 이것을 Ctrl+C와 같은 저장 종료로 처리한다. 20초 안에 안 끝나면 트레이가 강제 종료하고 로그에 `[tray] no exit within 20s`를 남긴다.
- 로그: `E:\webServer\ServerTray\logs\mindmap.log`, `stt.log` (**켤 때마다 새로 쓴다** — 종료 확인은 다시 켜기 전에 본다).
- 트레이가 띄운 서버가 있으면 `start-prod.cmd`·`start-stt.cmd`를 따로 실행하지 않는다(포트 충돌). 반대로 터미널로 띄운 서버가 포트를 잡고 있으면 트레이는 「포트 사용 중」으로 보이고 켜지 못한다.
- 원격(Claude 앱)에서 다시 켤 때는 `--control start`를 앱 터미널에서 실행하지 않는다(앱 종료와 함께 꺼질 수 있다). 트레이 UI 프로세스(`--autostart`)만 끝내고 `Start-ScheduledTask STvision-ServerTray`로 다시 띄우면, 꺼져 있는 자동 실행 서버를 트레이가 켠다(다른 서버의 `--serve` 프로세스는 건드리지 않는다).
- PC 전원만 켜고 로그인하지 않으면 서버는 뜨지 않는다.
- DB가 잠깐 끊겨도(DB 재시작·네트워크 순단) 서버는 죽지 않는다. 로그에 `[db] idle client error`가 남고 다음 요청부터 다시 연결한다.

## 5. ServerTray 등록 (제안 — 사용자 승인 후 별도 작업)

`E:\webServer\ServerTray`를 읽어 본 결과, **현재 ServerTray 코드로는 이 서비스를 등록할 수 없다. 코드 수정이 필요하다.**

| 걸리는 곳 | 현재 동작 | 이 서비스와 맞지 않는 점 |
|---|---|---|
| `Settings.Validate` | `Kind`는 `static`·`hanja`·`seupjak`·`suno`만 허용, `WebRoot\index.html` 필수 | Next 앱에는 `index.html`이 없다(`public` 폴더도 없음). 새 `Kind`가 필요 |
| `Server.Child()` | 종류별로 실행 파일·인수·환경변수가 고정 | `ENV_FILE=.env.prod`, `NODE_ENV=production`을 넘길 방법이 없다 |
| `Server.Healthy()` | `/api/health` 응답에 `ok:true` **와** `instance == Instance` 가 있어야 "실행 중" | 우리 응답은 `{ "ok": true }` 뿐 → 계속 "응답 확인 필요", `Start()`는 15초 후 실패 처리 |
| `Server.Stop()` / `HiddenServer` | 중지 이벤트 → 작업자 종료 → Job Object(`KILL_ON_JOB_CLOSE`)가 자식 프로세스를 **강제 종료** (seupjak만 사전 HTTP 중지 요청) | Node에 SIGINT/SIGTERM이 가지 않아 그레이스풀 종료가 실행되지 않는다 → 끄기 때마다 실시간 편집 미저장분 유실 가능 |

### 제안하는 등록 항목 (`servers.json`에 추가할 내용, ServerTray 수정 후)

```json
{
  "Id": "mindmap",
  "Name": "마인드맵",
  "Kind": "mindmap",
  "WebRoot": "E:\\webServer\\StvisionMindmap",
  "ServerRoot": "E:\\webServer\\StvisionMindmap",
  "Port": 9094,
  "AutoStart": true,
  "NetworkAccess": true,
  "Executable": "C:\\Program Files\\nodejs\\node.exe",
  "BasePath": "",
  "Instance": "stvision-mindmap",
  "DataRoot": "E:\\webServer\\StvisionMindmap\\runtime"
}
```

(`Executable`은 실제 설치된 Node 24 경로로 맞춘다. `where.exe node`로 확인.)

### 필요한 ServerTray 수정 (요약)

1. **`Kind = "mindmap"` 추가** — `Validate`: `ServerRoot\server.ts`, `ServerRoot\.env.prod`, `ServerRoot\.next\BUILD_ID`(빌드 완료) 존재 확인, `index.html` 검사 제외. `SettingsWindow`의 종류 목록·`presets.json`에도 추가.
2. **`Child()`** — `FileName = Executable`, `Arguments = "--import tsx server.ts"`, `WorkingDirectory = ServerRoot`, 환경변수 `NODE_ENV=production`, `ENV_FILE=.env.prod`, `PORT`, `HOSTNAME_BIND`(NetworkAccess에 따라 `0.0.0.0`/`127.0.0.1`), `APP_INSTANCE=<Instance>`.
3. **헬스 체크** — 앱 쪽 `/api/health`가 `APP_INSTANCE`가 있을 때 `instance`를 함께 돌려주도록 한 줄 추가(앱 작업), 또는 ServerTray에서 `mindmap` 종류는 `ok:true`만 확인.
4. **그레이스풀 종료** — 강제 종료 전에 Node가 저장할 기회를 줘야 한다. 둘 중 하나:
   - (권장) `RedirectStandardInput = true`로 자식을 띄우고, 중지 시 자식의 stdin을 닫은 뒤 최대 12초 기다렸다가 Job 종료. 앱 쪽은 `SHUTDOWN_ON_STDIN_END=1`일 때만 stdin 종료를 종료 신호로 처리(앱 작업, 이 환경변수 없이는 동작 안 함 — stdin이 처음부터 닫혀 있는 실행 환경에서 즉시 꺼지는 사고 방지).
   - 또는 seupjak처럼 루프백 전용·토큰 보호 중지 API(`POST /api/_control/stop`)를 두고 `Stop()`에서 먼저 호출.
5. 로그는 기존처럼 `ServerTray\logs\mindmap.log`.

ServerTray 수정과 앱 쪽 3·4번 연결은 이 작업에 포함하지 않았다(사용자 승인 후 별도 작업). 그 전까지는 4장의 수동 실행을 쓴다.

## 6. 백업

| 대상 | 위치 | 방식 |
|---|---|---|
| PostgreSQL | 192.168.0.38 `~/mindmap-db/backups/mindmap-YYYYMMDD.dump` | `backup` 컨테이너가 매일 03:00 `pg_dump -Fc`, 14일 보관 (자동) |
| 업로드 이미지 | 앱 PC `E:\webServer\StvisionMindmap\runtime\uploads\` | **아직 자동 백업 없음 → 아래 제안** |
| 설정 | 앱 PC `.env.prod`, DB 서버 `~/mindmap-db/.env` | 바뀔 때 수동으로 안전한 곳(암호 관리자 등)에 보관 |

### 업로드 폴더 백업 제안

DB 덤프 직후 시간에 맞춰 NAS 공유 폴더로 복사한다(덮어쓰기만, 삭제는 따라 하지 않음 — 지워진 이미지도 과거 버전 복원에 필요할 수 있다).

```powershell
# 수동 실행
robocopy E:\webServer\StvisionMindmap\runtime\uploads \\192.168.0.10\backup\mindmap\uploads /E /XO /R:2 /W:5 /NP /LOG+:E:\webServer\StvisionMindmap\runtime\uploads-backup.log

# 매일 03:30 예약 (사용자가 직접 등록, NAS 공유 폴더 이름은 실제에 맞게)
schtasks /Create /TN "Mindmap uploads backup" /SC DAILY /ST 03:30 /TR "robocopy E:\webServer\StvisionMindmap\runtime\uploads \\192.168.0.10\backup\mindmap\uploads /E /XO /R:2 /W:5 /NP"
```

`FILE_DIR`(기본 `runtime\files`)도 같은 방식으로 복사한다: 회의 자료 원본, 프로젝트에 저장한 회의록, 노드 첨부가 여기 있고, DB의 `stored_file` 표가 이 파일들을 가리킨다(DB만 복구하면 받기가 404).

```powershell
robocopy E:\webServer\StvisionMindmap\runtime\files \\192.168.0.10\backup\mindmap\files /E /XO /R:2 /W:5 /NP /LOG+:E:\webServer\StvisionMindmap\runtime\files-backup.log
schtasks /Create /TN "Mindmap files backup" /SC DAILY /ST 03:40 /TR "robocopy E:\webServer\StvisionMindmap\runtime\files \\192.168.0.10\backup\mindmap\files /E /XO /R:2 /W:5 /NP"
```

DB 덤프도 다른 기계에 한 벌 더 두는 것을 권장한다(예: NAS가 192.168.0.38의 `~/mindmap-db/backups`를 주기적으로 가져오기).

## 7. 복구

1. 앱 중지(Ctrl+C).
2. DB 서버(192.168.0.38)에서:
   ```bash
   cd ~/mindmap-db
   docker compose exec -T db pg_restore -U mindmap -d mindmap --clean --if-exists < backups/mindmap-YYYYMMDD.dump
   ```
   (컨테이너 안 로컬 소켓은 pg_hba에서 `trust`라 비밀번호 없이 된다. 전체를 새로 만들 때는 `docker compose down` → 볼륨 삭제는 하지 말고, 먼저 덤프 파일이 정상인지 `pg_restore -l`로 확인.)
3. 업로드 이미지: 백업 위치에서 `runtime\uploads\`로 복사(`robocopy <백업> E:\webServer\StvisionMindmap\runtime\uploads /E`). 저장 파일도 `runtime\files\`로 같은 방법으로 복사.
4. 앱 PC에서 `npm.cmd run db:migrate:prod` (덤프가 예전 스키마면 최신으로 올림) → `.\start-prod.cmd`.
5. 확인: 로그인, 맵 열기, 이미지 표시, 버전 기록.

## 8. 업데이트

**먼저 (두 방법 공통)**
- **아무도 편집하지 않을 때만** 배포한다. 시작 전에 사용자들에게 공지한다(예: "10분 뒤 1~2분간 접속이 끊깁니다").
- 서버를 끄기 직전, 열려 있는 맵 화면 위쪽 상태가 **「저장됨」** 인지 확인한다(「저장 중…」·「연결 끊김」이면 저장될 때까지 기다린다). Ctrl+C도 미저장분을 저장하지만 이것이 이중 안전장치다.
- 그날 DB 덤프가 있는지 확인한다(6장). 마이그레이션은 되돌리기 어렵다.
- **마이그레이션(`db:migrate:prod`)은 항상 새 코드를 시작하기 전에** 실행한다. 새 코드는 새 테이블·열을 전제로 한다.

### 8-1. 짧은 중단 배포 (기본 — `package-lock.json`이 바뀌지 않았을 때)

서버가 도는 동안 **다른 폴더(`.next-staging`)에 빌드**해 두고, 서버를 끈 뒤 그 내용을 `.next`에 복사해 바꿔 끼운다. 중단 시간은 종료 + 복사(약 3초) + 마이그레이션 + 시작(보통 1분 안쪽)이다.

```powershell
cd E:\webServer\StvisionMindmap
git pull
git diff --stat ORIG_HEAD HEAD -- package-lock.json  # 출력이 있으면 8-2(전체 배포)로
# 1) 서버가 도는 동안 빌드 (이 창에만 NEXT_DIST_DIR 설정)
$env:NEXT_DIST_DIR = ".next-staging"
npm.cmd run build
Remove-Item Env:NEXT_DIST_DIR                        # 꼭 지운다 (start-prod.cmd도 지우지만 이 창의 다른 명령을 위해)
git status --short                                   # 출력 없어야 한다 (tsconfig.json 등이 바뀌면 git checkout -- <파일>)
# 2) 되돌리기용으로 지금 빌드를 .next-old에 복사 (서버가 돌아도 된다)
robocopy .next .next-old /MIR /XD cache /NFL /NDL /NJH /NP
# 3) 웹 서버 끄기: E:\webServer\ServerTray\ServerTray.exe --control stop mindmap
#    → logs\mindmap.log 끝에 "> shutdown complete" 확인 (터미널로 띄운 경우: 그 창에서 Ctrl+C)
# 4) 바꿔 끼우기: .next-staging 내용으로 .next를 맞춘다 (cache 폴더는 그대로 둔다)
robocopy .next-staging .next /MIR /XD cache /NFL /NDL /NJH /NP
Get-Content .next\BUILD_ID, .next-staging\BUILD_ID   # 두 줄이 같아야 한다
# 5) 마이그레이션 → 시작
npm.cmd run db:migrate:prod
# 시작: 트레이 아이콘 → 마인드맵 → 켜기 (원격이면 4장 트레이 설명의 Start-ScheduledTask 방법)
```

- `next.config.ts`는 `distDir: process.env.NEXT_DIST_DIR || ".next"`이다. 빌드할 때만 `.next-staging`을 쓰고, **운영 서버는 언제나 `.next`에서 뜬다**(`start-prod.cmd`는 `NEXT_DIST_DIR`을 비운 뒤 시작하고, `.env.prod`에는 `NEXT_DIST_DIR`을 넣지 않는다). 빌드 결과에는 빌드 때 폴더 이름이 박혀 있지만(라우트 모듈의 `distDir:".next-staging"`, `required-server-files.json`), 다른 이름 폴더로 옮겨 띄워도 페이지·API·실시간 편집·AI가 정상 동작하는 것을 확인했다(2A 최종 점검: `.next-staging` 빌드를 다른 폴더에 복사해 `NEXT_DIST_DIR`로 띄움).
- **`Rename-Item`(폴더 이름 바꾸기) 대신 `robocopy /MIR`를 쓴다.** 편집기·파일 감시 프로그램이 `.next*` 폴더를 감시하면 서버를 꺼도 폴더 이름 바꾸기가 "액세스 거부"로 실패한다(개발 PC에서 실제로 발생). 복사는 그래도 된다.
- `robocopy`의 종료 코드는 0~7이 성공이다(1 = 파일 복사함). PowerShell이 오류처럼 보여도 8 이상이 아니면 정상이다.
- `tsconfig.json`에는 `.next-staging/types` 경로가 이미 들어 있어 빌드가 추적 파일을 바꾸지 않는다. 바뀌어 있으면 `git checkout -- tsconfig.json`(다음 `git pull`이 막히지 않게).
- 되돌리기: 서버 종료 → `robocopy .next-old .next /MIR /XD cache` → `git checkout <이전 커밋>` → 시작. 단 **이미 적용된 마이그레이션은 되돌리지 않는다**(덤프로 복구, 7장).
- `git pull`은 서버가 도는 중에 해도 된다(서버는 시작할 때 읽은 코드와 `.next`로 돈다). `npm ci`는 안 된다(아래).

### 8-2. 전체 배포 (`package-lock.json`이 바뀌었을 때)

```powershell
# 1) 실행 중인 서버를 먼저 Ctrl+C로 끈다 ("> shutdown complete" 확인)
cd E:\webServer\StvisionMindmap
git pull
npm.cmd ci
npm.cmd run db:migrate:prod
npm.cmd run build
.\start-prod.cmd
```

- **반드시 서버를 끈 뒤에** 한다. Windows에서는 실행 중인 프로세스가 `node_modules` 파일을 잠가 `npm ci`가 실패할 수 있고, `npm run build`(기본 `.next`)는 실행 중인 서버가 쓰는 `.next`를 덮어쓴다. 빌드 시간만큼 중단된다.

## 9. 문제 해결

| 증상 | 확인할 것 |
|---|---|
| 외부에서 **502 Bad Gateway** | NAS는 살아 있고 앱이 꺼져 있다. 앱 PC에서 `http://localhost:9094/api/health` 확인 → 안 되면 `.\start-prod.cmd` 후 출력 확인 |
| 서버가 바로 꺼지며 `missing required settings` | `.env.prod`에 해당 키가 없다(2장) |
| 502인데 앱 PC에서는 health 정상 | Windows 방화벽 인바운드 9094가 192.168.0.10만 허용인지, 앱 PC IP가 192.168.0.51 그대로인지, NAS 역방향 프록시 대상이 `http://192.168.0.51:9094`인지 |
| 화면은 뜨는데 실시간 편집이 "연결 중"에서 멈춤 | NAS 역방향 프록시 → 해당 규칙 → 사용자 지정 헤더에 **WebSocket** 헤더(`Upgrade`, `Connection`)가 있는지. 없으면 `/collab` 연결이 실패한다 |
| 로그인 후 다시 로그인 화면 / 쿠키 안 남음 | `http://` 주소나 IP로 접속하지 않았는지(반드시 `https://stvision.synology.me:9094`). `APP_URL`이 정확히 이 주소인지 |
| 로그인 시 `Invalid origin` | 접속 주소가 `APP_URL`과 다르다(포트·https 포함 정확히 일치해야 함) |
| 여러 사람이 동시에 로그인 거부(429 Too Many Requests) | NAS IP가 바뀌어 `TRUSTED_PROXY_IPS`와 다르면 모든 사용자가 NAS 주소 하나로 묶인다. NAS IP 확인 후 키 수정·재시작. 사내 사용자만 막히면 사내가 공인 IP 하나로 보이는 것 → `AUTH_SIGNIN_MAX`를 올린다(2장). 초대 링크 가입이 429면 `SIGNUP_RATE_LIMIT_MAX`도 같은 이유(가입 제한은 초대 가입도 센다). 제한은 메모리에만 있어 재시작하면 풀린다 |
| 저장·삭제 등 버튼이 403 `CROSS_ORIGIN_REQUEST` | 다른 주소(IP, http, 다른 포트)로 접속한 화면에서 보낸 요청이다. 반드시 `APP_URL`과 같은 주소로 접속 |
| 가입 신청이 "지금은 받지 않고 있습니다" | 승인 대기 계정이 `SIGNUP_PENDING_MAX`(기본 50) 이상. `/admin/users`에서 대기 계정 승인·정리 |
| DB 연결 실패 | 192.168.0.38에서 `docker compose ps`, pg_hba가 192.168.0.51만 허용하는지, 앱 PC IP 변경 여부 |

## 10. AI 크레딧·CLI 대체 운영 (`/admin/ai`)

- `/admin/ai`에서 이번 달 예상 비용(API만), 예산, 기능별 모델, 사용자별·기능별 사용량을 본다.
- API 계정 크레딧이 떨어지면 서비스가 자동으로 "크레딧 소진" 상태가 되고, 일반 사용자의 AI 요청은 막힌다. 서버가 1시간마다 다시 확인해 충전되면 자동으로 풀린다.
- 소진 중에는 `/admin/ai`의 **CLI 대체 사용자**로 지정한 1명(마스터)의 요청만 이 PC의 `claude` CLI(Claude Code)로 처리한다. 그 외 사용자의 요청은 CLI에 절대 가지 않는다.
- CLI 대체 조건: 서버를 실행한 Windows 계정에서 `claude`가 로그인돼 있어야 한다. PATH에서 못 찾으면 `.env.prod`에 `CLAUDE_CLI_PATH`를 지정. ServerTray 등 다른 계정/서비스로 띄우면 그 계정 기준이다.
- 충전 후 바로 풀려면 `/admin/ai`의 **충전 확인** 버튼을 누른다(1시간 자동 재확인을 기다리지 않음).
- `ANTHROPIC_API_KEY`가 없으면 자동 재확인도 없다.

## 11. 한글(HWPX) 내보내기 주의

- 한글(.hwpx) 내보내기는 자동 테스트에서 파일 구조(ZIP·XML)와 내용만 검증했다. **실제 한컴오피스 한글에서 열어 확인하기 전까지는 "미검증"으로 취급한다.**
- 운영 공개 후 처음 몇 개 파일은 관리자가 한글에서 직접 열어 보고, 깨지면 Word(.docx) 내보내기를 안내한다.

## 12. 공개 전 체크리스트

- [ ] 전체 브랜치(`phase1-mvp`) 검토 완료, 인터넷 노출 관련 보류 항목(가입 경쟁 조건, 마지막 관리자 보호 등) 정리
- [ ] `.env.prod` 키 확인(2장), `AUTH_RATE_LIMIT`·`AI_FAKE` 없음
- [ ] **`npm.cmd run db:migrate:prod`** (첫 시작 전 반드시), `npm.cmd run build` 성공, `.\start-prod.cmd`로 시작해 health 정상, 시작 로그의 `trusted proxies`가 NAS IP이고 경고 없음
- [ ] 수동 종료 확인: 서버 창에서 Ctrl+C → `> shutdown complete` 출력 후 종료되는지(`forcing exit`가 아니어야 함). 다시 `.\start-prod.cmd`
- [ ] 공개 후 실제 클라이언트 IP 확인: 외부(LTE)에서 로그인한 뒤 DB에서 `select ip_address, created_at from session order by created_at desc limit 5;` → NAS 주소(192.168.0.10)가 아니라 실제 공인 IP여야 한다. NAS 주소만 보이면 `TRUSTED_PROXY_IPS`/NAS X-Forwarded-For 설정 확인
- [ ] 사내 IP 확인: 사무실 PC에서 로그인한 뒤 `select ip_address, created_at from session order by created_at desc limit 5;` (또는 서버 로그) → 사무실 사용자들이 모두 같은 IP로 보이지 않는지 확인. 모두 한 IP(예: NAS 헤어핀 NAT)면 로그인·가입 제한에 같이 걸리므로 `.env.prod`의 `AUTH_SIGNIN_MAX`·`SIGNUP_RATE_LIMIT_MAX`를 올린다
- [ ] 큰 업로드 확인: 외부에서 약 9MB 이미지를 NAS를 거쳐 업로드 → 성공해야 한다(실패하면 DSM 역방향 프록시의 본문 크기 제한 확인)
- [ ] 교차 출처 요청 거부 확인: 외부에서 `curl.exe -s -o NUL -w "%{http_code}" -X POST -H "Origin: https://evil.example" https://stvision.synology.me:9094/api/account/logout` → `403`. 앱 화면에서 로그아웃·저장은 정상
- [ ] 첫 관리자 생성, 외부(LTE)에서 로그인·실시간 편집·이미지 업로드 확인, 사내에서도 같은 주소로 확인
- [ ] NAS 역방향 프록시 WebSocket 헤더, 방화벽 9094 = 192.168.0.10만
- [ ] 업로드 폴더 백업 예약(6장)
- [ ] ServerTray 등록 여부 결정(5장)

## 13. 회의록과 STT 서비스 (`MEETINGS_ENABLED`)

회의록은 **기본으로 꺼져 있다**(dark). 켜기 전에 14장 체크리스트를 모두 마친다. 이 장은 켤 때와 켠 뒤의 운영 절차다.

### 구성

```
브라우저 ──https──▶ NAS 역방향 프록시 ──▶ 앱 PC :9094  node server.ts
                     (/collab, /meeting-audio WebSocket)      │ HTTP + WS, 헤더 X-STT-Key
                                                              ▼
                                         앱 PC 127.0.0.1:9095  stt\start-stt.cmd (Python, GPU)
```

- STT 서비스는 **같은 PC의 루프백(127.0.0.1:9095)에서만** 듣는다. 방화벽 규칙은 필요 없다. 브라우저가 직접 붙지 않는다(`Origin` 헤더가 있는 요청은 항상 거절).
- 녹음 파일: `MEETING_DIR`(기본 `E:\webServer\StvisionMindmap\runtime\meetings\`).
- 회의 AI는 시스템 사용자 **`meeting-ai`**(마이그레이션 0006이 만듦, 정지 상태, 로그인 불가)로 맵을 고친다. **이 사용자를 지우거나 정지를 풀지 않는다** — 지우면 회의 맵 쓰기가 실패하고, 정지를 풀면 로그인할 수 있는 계정이 된다. AI 사용량은 회의를 만든 사람에게 잡힌다.

### `.env.prod`에 넣을 값 (이 문서에는 값을 적지 않는다)

- `MEETINGS_ENABLED=1` — 체크리스트를 마친 뒤에만.
- `STT_SECRET=<64자리 16진수 등 영문·숫자>` — 새로 만든다(예: PowerShell `-join ((1..32) | % { '{0:x2}' -f (Get-Random -Max 256) })`).
- `FFMPEG_PATH=<ffmpeg.exe 전체 경로>` — `where.exe ffmpeg`로 찾을 수 없을 때만.
- `MEETING_DIR` — 기본 폴더가 아닌 다른 디스크를 쓸 때만.
- `STT_URL` — 넣지 않는다(기본값).

### STT 서비스 시작

1. **STT 먼저, 웹 서버는 그다음.** 웹 서버가 먼저 떠도 동작은 하지만, STT가 뜨기 전에 끝난 회의는 "대기 중 — 음성 인식 PC가 꺼져 있어요"로 기다렸다가 STT가 뜨면 처리된다.
2. 새 터미널 창을 열고 제목을 붙인다: `title mindmap stt`
3. 실행:
   ```powershell
   cd E:\webServer\StvisionMindmap\stt
   .\start-stt.cmd
   ```
   - 처음 실행하면 `stt\.venv`를 만들고 패키지를 설치한다(수 분). CUDA 확인에 실패하면 `torch has no CUDA` 메시지를 내고 끝난다 → `requirements.txt` 안내대로 cu128 torch를 다시 설치.
   - `start-stt.cmd`는 `STT_SECRET`·`FFMPEG_PATH`를 **그 창의 환경변수에 없으면 `..\.env.prod`에서 읽는다.** 그래서 웹 서버와 같은 값이 자동으로 쓰인다(다른 파일을 쓰려면 `STT_ENV_FILE`). `.env.prod`의 그 두 줄은 `키=값` 형식, 따옴표·공백 없이 쓴다.
   - `WARNING: STT_SECRET is not set`이 보이면 `.env.prod`에 `STT_SECRET`이 없는 것이다 — 회의록을 켠 상태로 두지 않는다.
   - `MEETINGS_ENABLED=1`(창의 환경변수 또는 `..\.env.prod`)인데 `STT_SECRET`이 없으면 `ERROR: MEETINGS_ENABLED=1 but STT_SECRET is not set - not starting.`을 내고 **시작하지 않는다**(값은 화면에 찍지 않는다).
4. 확인: 이 PC에서 `curl.exe -s -H "X-STT-Key: <값>" http://127.0.0.1:9095/health`, 웹 서버의 `http://localhost:9094/api/health` → `{"ok":true,"stt":true}` (회의록이 꺼져 있으면 `stt`는 항상 `false`, 결과는 약 10초 캐시).
5. 종료: 그 창에서 Ctrl+C. 처리 중이던 받아쓰기는 웹 서버가 STT가 다시 뜬 뒤 다시 보낸다.

### ffmpeg

- 웹 서버(업로드 변환, 녹음 조각 합치기)와 STT 서비스 모두 ffmpeg가 필요하다. 설치 후 `where.exe ffmpeg` 또는 `ffmpeg -version`으로 확인. PATH에 없으면 `.env.prod`에 `FFMPEG_PATH`.

### NAS 역방향 프록시

- 녹음은 `wss://…/meeting-audio`로 들어온다. **`/collab`과 같은 WebSocket 헤더(`Upgrade`, `Connection`)가 `/meeting-audio`에도 적용**돼야 한다(규칙이 경로별이면 추가, 전체 규칙이면 그대로). 안 되면 녹음 화면이 "연결 중"에 머문다.
- 녹음 파일 올리기는 5MB 조각으로 보내므로 본문 크기 제한은 이미지 업로드와 같은 수준이면 된다.

### 관리자 설정 (`/admin/settings` → 회의)

- 회의록이 켜져 있을 때만 보인다. 기본 녹음 시간, 연장 단위, 종료 예고, 최대 녹음 시간, 동시 녹음 수, **1인 월 회의 시간(0 = 제한 없음)**, 중간 정리 주기, 업로드 최대 길이·크기, 음성 인식 모델.
- 업로드 안내·오류 문구("○시간, ○GB까지")는 이 설정값에서 만들어진다.
- 최종 보고서는 회의당 최대 5번 만든다(비용 상한). 한도(AI_LIMIT)·크레딧 소진(AI_EXHAUSTED)처럼 **모델에 닿지 않은 실패는 횟수에서 빼 준다.** 서버 재시작으로 끊긴 시도는 돌려주지 않는다(과금됐는지 알 수 없어서).

### 백업

- `MEETING_DIR` 아래 회의별 폴더(`audio.wav`, 조각)가 녹음 원본이다. 6장 업로드 폴더와 같은 방식으로 NAS에 복사한다(예: `robocopy <MEETING_DIR> \\192.168.0.10\backup\mindmap\meetings /E /XO …`). `audio.wav`는 1시간에 약 115MB(16kHz 16bit 모노)이고, 실시간 녹음은 조각(`chunks\*.pcm`)도 같은 크기로 남아 **1시간에 약 230MB** — 디스크 여유를 주기적으로 본다(Opus 압축은 2C 계획).
- 받아쓰기·보고서는 DB에 있으므로 DB 덤프로 백업된다.

### 문제 해결

| 증상 | 확인할 것 |
|---|---|
| 회의 화면이 404 | `MEETINGS_ENABLED=1`이 `.env.prod`에 있고 웹 서버를 다시 시작했는지 |
| "대기 중 — 음성 인식 PC가 꺼져 있어요" | `mindmap stt` 창이 살아 있는지, `/api/health`의 `stt` |
| STT 로그에 401/403 | 두 프로세스의 `STT_SECRET`이 다르다 → `.env.prod` 값 확인 후 둘 다 재시작 |
| 녹음 화면 "연결 중"에서 멈춤 | NAS의 `/meeting-audio` WebSocket 헤더 |
| 업로드 "변환할 수 없어요" | ffmpeg 설치·`FFMPEG_PATH` |
| 실시간 받아쓰기가 늦다 | 같은 GPU를 다른 프로그램(예: WanGP)이 쓰고 있지 않은지 |

## 14. Meetings launch checklist (회의록 켜기 전 — `MEETINGS_ENABLED=1` 전에 모두 확인)

배포(코드 반영)는 회의록이 꺼진 채로 해도 된다. 아래는 **운영에서 `MEETINGS_ENABLED=1`을 넣기 전에** 확인할 항목이다. 배포·켜기는 사용자 승인 후에만 한다.

### 14-0. 2026-12-01 켜기 기록 (사용자 승인: 「통과하면 켜기」)

**현재 실행 방식 (시작 순서)**
1. 터미널 탭 `mindmap stt`: `.\stt\start-stt.cmd`. `torch ... cuda True`, `Uvicorn running on http://127.0.0.1:9095`가 보이면 다음으로 간다.
2. 터미널 탭 `mindmap prod`: `.\start-prod.cmd`. `/api/health`가 `{"ok":true,"stt":true}`여야 한다.
- 끌 때는 반대 순서다. 웹 서버를 Ctrl+C로 끄고 `shutdown complete`를 확인한 뒤 STT를 끈다. PC를 재부팅했으면 두 탭을 위 순서로 다시 띄운다(자동 시작은 아직 없음).
- **2026-12-02부터는 위 두 탭 대신 「서버 관리」 트레이가 같은 순서로 띄운다**(로그인 시 자동 실행, 4장 트레이 설명).
- `.env.prod`에 `STT_SECRET`(자동 생성)과 `MEETINGS_ENABLED=1`이 들어 있다. 회의록을 끌 때는 `MEETINGS_ENABLED` 줄을 지우고 웹 서버를 다시 시작한다.

**시험 결과**: 별도 시험 서버(포트 9096, 임시 Postgres, 실제 STT·실제 AI)에서 확인한 뒤 운영을 켰다.
- **업로드(합성 한국어 66분, 화자 3명)**
  - 전체 3분 17초: 받아쓰기·화자 나누기 2.5분, 최종 보고서 45초. 300초 제한에는 한참 못 미친다.
  - 글자 오류율 약 1.1%. `final_runs` 1, 비용 약 $0.10(claude-sonnet-5-5).
- **실시간 녹음(가짜 마이크)**
  - 중간 보고서와 회의 맵이 자랐다.
  - 녹음 중 새로고침하면 「이어서 녹음」 버튼이 바로 나오고, 누르면 조각 번호가 끊김 없이 이어진다(`hasGaps` false).
- **녹음 중 서버 Ctrl+C**
  - `shutdown complete`가 나왔다(`forcing exit` 아님).
  - 다시 시작한 뒤 녹음 조각이 끊김 없이 이어졌다(239개 연속).
- **실제 Postgres**
  - `scripts/smoke-rename-lock.ts`: SMOKE OK(50회).
  - `scripts/smoke-mail-claim.ts`: OK.
- **환경**: `STT_FAKE`·`AI_FAKE`·`MEETING_INTERIM_SEC`가 파일·Machine·User 어디에도 없다. `meeting-ai` 계정은 정지 상태로 1줄만 있다.
- **NAS 경유**
  - `/meeting-audio` WebSocket이 앱까지 연결된다(잘못된 토큰이면 앱이 4401로 닫음).
  - 5MB 업로드 조각이 앱까지 도착한다.
- **운영 점검**: 임시 점검 계정으로 localhost에서 3분 업로드 회의를 돌렸다. 30초 만에 완료됐고 실제 AI 보고서와 맵이 만들어졌다. 점검 계정·회의·맵은 모두 지웠다.
- **GPU**: STT는 쉬고 있을 때 VRAM 약 3.1GB를 차지한다(RTX 3060 12GB).

**켠 뒤 확인 (미검증)**
- 화자 나누기 품질: 합성 음성(한 목소리의 음높이만 바꿈)으로는 판단할 수 없다. 이 시험에서는 3명이 2명으로 나뉘었다. 실제 회의로 확인한다.
- 실제 휴대폰·태블릿 마이크, LTE 외부 녹음.
- `.hwpx`를 실제 한글에서 열어 보기.
- NAS 접근 로그의 `/meeting-audio?token=` 기록: 사용자가 NAS를 바꾸지 않기로 했다.
  - 토큰은 회의·사용자에 묶인 HMAC이고 5분 동안 유효하다. 연결할 때마다 권한을 다시 확인한다.
  - 한 번 쓰면 끝나는 토큰은 아니다.
- 그날 DB 덤프: DB 서버의 매일 03:00 자동 덤프를 기준으로 했다. 이 PC에서는 파일을 직접 확인하지 못했다.
- 회의 AI 비용은 기존 사람별 AI 한도를 같이 쓴다(사용자 결정). `/admin/ai`에서 첫 회의 비용을 본다.

**배포 순서**
- [ ] 8장 절차로 배포(공지, 「저장됨」 확인, 그날 DB 덤프). **`npm.cmd run db:migrate:prod`**(0006 `meeting-ai` 사용자·맵 키, 0007 최종 보고서 횟수)는 **새 코드를 띄우기 전에** 적용
- [ ] 이전 0007을 적용했던 개발·e2e DB는 새로 만든다(0007이 다시 생성됨)
- [ ] **마이그레이션 직후** `meeting-ai` 사용자가 있고 정지 상태인지 확인. 0006은 조건 없는 `ON CONFLICT DO NOTHING`이라, 같은 id·이메일·username의 행이 이미 있으면 **조용히 건너뛰어** 정지되지 않은 행이 남을 수 있다:
  `select id, username, role, banned, status from "user" where id = 'meeting-ai' or username = 'meeting-ai';` → 한 줄, `id = meeting-ai`, `banned = true`, `role = user`. 다르면 켜지 말고 원인 확인(`/admin/users`에서 지우거나 정지 해제하지 않기)
- [ ] `.env.prod`와 **이 PC의 시스템·사용자 환경변수**에 `STT_FAKE`·`AI_FAKE`·`MEETING_INTERIM_SEC`가 **없는지**(테스트 전용. `STT_FAKE=1`은 가짜 STT로 회의록을 켜 버린다):
  `Select-String -Path .env.prod -Pattern '^(STT_FAKE|AI_FAKE|MEETING_INTERIM_SEC)='` → 출력 없음,
  `[Environment]::GetEnvironmentVariable('STT_FAKE','Machine')`, `...('STT_FAKE','User')`(세 이름 모두) → 빈 값
- [ ] 끄기·켜기 전 보안 수정 반영 확인: **I-3**(연장한 회의는 관리자가 최대 녹음 시간을 줄이고 서버를 다시 시작해도 늦게 온 조각을 받음, `maxSeq = max(hardCapSec, limitSec) + 60`)과 **I-4**(회의 실시간 이벤트(SSE)는 열려 있는 동안 60초마다 권한을 다시 확인하고, 권한을 잃으면 `gone` 이벤트로 닫음) — 둘 다 2A 최종 수정에서 완료

**STT PC (이 PC)**
- [ ] STT 서비스 설치(`stt\start-stt.cmd` 첫 실행) 성공, `torch ... cuda True`
- [ ] STT를 상시 실행 방식으로 등록(별도 창 `mindmap stt` 또는 ServerTray/작업 스케줄러 — 결정 필요), 웹 서버보다 먼저 시작
- [ ] `.env.prod`에 `STT_SECRET` 설정, STT 시작 로그에 `STT_SECRET is not set` 경고 없음, `/api/health` → `"stt":true`
- [ ] GPU 공유: 다른 GPU 작업(WanGP 등)이 돌 때 실시간 받아쓰기 지연 확인. large-v3 로드 전 VRAM 확인(부족하면 turbo로 대체되는지 `/health`에서)
- [ ] ffmpeg 설치(`ffmpeg -version`), 필요하면 `FFMPEG_PATH`

**실제 API·실제 Postgres 스모크 (가짜 STT/AI로는 검증되지 않은 것)**
- [ ] 긴 회의(1시간 이상) 실제 녹음 → 실제 STT 전체 받아쓰기(`run_job`)와 실제 Anthropic API 최종 보고서. **큐 막힘 시간**(최종 보고서가 도는 동안 다음 회의가 기다리는 시간, 최악 부분당 약 10분)을 재고, 최종 호출 제한 시간 **300초**(`FINAL_TIMEOUT_MS`, 재시도 1회)가 맞는지 조정
- [ ] 실제 PostgreSQL에서 화자 이름 바꾸기와 최종 보고서 저장(`saveFinal`의 행 잠금)이 겹칠 때 새 보고서가 덮어써지지 않는지(테스트는 PGlite)
  - 확인: 앱 폴더에서 `npx tsx scripts/smoke-rename-lock.ts`. 임시 Postgres(포트 54340, `runtime/smoke-rename-pg`, 끝나면 지움)에서 두 순서로 각 25번 겹치게 돌린다. `SMOKE OK: new final report kept and renamed in every run …`가 나와야 한다.
- [ ] 화자 수 추정: 혼자 녹음한 메모가 화자 2명으로 나뉘면 이름 붙이기로 합칠 수 있는지(R3/R11)
- [ ] **종료 시간 예산**: 회의록을 켜면 Ctrl+C 때 실시간 편집 저장(최대 5초)과 녹음 소켓 정리(최대 3초)가 이어져 강제 종료 한도 **8초**를 다 쓸 수 있다. 실제 녹음 중인 회의가 있을 때 Ctrl+C → `> shutdown complete`가 나오는지(`forcing exit`가 아닌지) 한 번 확인. `forcing exit`면 미저장 편집을 잃을 수 있으니 원인 확인 전에는 녹음 중 재시작하지 않는다
- [ ] 스모크 중 `npm test`를 돌린다면 `mcp.test.ts`의 `editMap`/`delete_branch` 간헐 실패를 지켜본다(원인 미확인, collab 언로드·재로드 경합 의심). 실패하면 **메시지를 기록**한다. 실제 맵에서도 AI·MCP로 가지를 연달아 지울 때 이상이 없는지 본다

**비용**
- [ ] 회의 AI 예산을 따로 둘지 결정(지금은 회의를 만든 사람의 월 AI 한도·전체 예산을 같이 씀). `/admin/ai`에서 첫 몇 회의의 비용 확인
- [ ] `/admin/settings` → 회의: 1인 월 회의 시간(기본 600분, 0 = 제한 없음), 동시 녹음 수(기본 3) 확인
- [ ] 최종 보고서 횟수 초기화(필요할 때만): 회의당 5번 상한에 닿았는데 **서버·API 쪽 문제로 낭비된 시도**(예: 재시작으로 끊김, 잘못된 모델 설정)라 다시 만들어야 할 때, 관리자가 비용을 감안하고 DB에서 직접:
  `update meeting_report set final_runs = 0 where meeting_id = '<회의 id>';` (회의 id는 회의 주소 `/meetings/<id>`). 사용자가 같은 회의를 계속 다시 만드는 것을 풀어 주는 용도로는 쓰지 않는다

**저장소**
- [ ] `FILE_DIR` 디스크 여유(프로젝트당 한도 × 프로젝트 수가 상한, 관리자 설정 「프로젝트당 저장 공간」), NAS 백업 예약(6장)
- [ ] `MEETING_DIR` 디스크 여유(실시간 녹음 1시간 ≈ 230MB(wav + 조각), 업로드는 변환 뒤 원본 삭제로 ≈ 115MB), NAS 백업 예약(13장)

**네트워크**
- [ ] NAS 역방향 프록시에서 `/meeting-audio` WebSocket 허용(`/collab`과 같게). 외부(LTE)에서 녹음 → 받아쓰기 확인
- [ ] `/meeting-audio?token=…`의 **토큰 쿼리 문자열이 NAS 프록시 접근 로그에 남지 않게** 한다(로그를 끄거나, 쿼리 없이 경로만 기록). 토큰은 5분간 유효해, 그 사이 로그를 본 사람이 녹음 소켓에 붙을 수 있다. 앱 서버 로그에는 토큰을 찍지 않는다
- [ ] 외부에서 큰 녹음 파일(수백 MB) 업로드가 NAS를 거쳐 끝까지 가는지(조각 5MB)

**화면·기타**
- [ ] 회의 → 한글(.hwpx) 내보내기를 실제 한글에서 열어 확인(11장과 같은 이유로 미검증)
- [ ] 마이크 권한 거부·탭 두 개·네트워크 끊김 후 재연결에서 녹음 조각이 사라지지 않는지 실제 기기(태블릿 포함)에서 한 번
- [ ] 위 항목을 마친 뒤 `.env.prod`에 `MEETINGS_ENABLED=1` → 웹 서버 재시작 → `/api/health` `"stt":true`, 짧은 회의 하나로 녹음·받아쓰기·보고서·맵 확인

## 15. 이메일 알림 (`SMTP_HOST` · `MAIL_FROM`)

메일은 **기본으로 꺼져 있다.** `SMTP_HOST`와 `MAIL_FROM`이 둘 다 `.env.prod`에 있어야 켜진다. 꺼져 있으면 메일을 쌓지도 보내지도 않고, 설정 화면의 「메일 알림」 칸에는 "메일 기능이 아직 꺼져 있어요", 관리자 화면 위쪽에는 「메일 꺼짐」이 보인다.

### 보내는 메일

- 프로젝트·맵에 초대받았을 때(초대받은 사람), 매일 08:00(한국 시간) 오늘 시작하거나 끝나는 내 프로젝트 일정(완료 제외, 없으면 안 보냄), 회의 최종 보고서가 완성됐을 때(회의를 만든 사람), 새 가입 신청(관리자, 관리자당 시간당 10통까지).
- 받는 주소는 각자 계정 정보의 **연락용 이메일**. 종류마다 설정 화면에서 끌 수 있다(기본은 받기).
- 메일에는 **제목과 열기 링크만** 들어간다(메모·노드 글·보고서 본문·받아쓰기는 넣지 않음). 링크는 `APP_URL` 기준 — `APP_URL`이 없으면 메일을 쌓지 않는다.
- 08:00에 서버가 꺼져 있었으면, 12:00 전에 켜질 때 그날 알림을 보낸다. 12:00 이후에 켜지면 그날은 건너뛴다. 다시 켜도 같은 날 두 번 가지 않는다.

### 메일 켜기 전 확인

- [ ] 보낼 메일 계정을 정했다(회사 메일 / Synology MailPlus / Gmail 앱 비밀번호).
- [ ] **실제 Postgres에서 보내기 대기열 확인**: 앱 폴더에서 `npx tsx scripts/smoke-mail-claim.ts`. 임시 Postgres(포트 54339, `runtime/smoke-mail-pg`, 끝나면 지움)를 띄워 메일 30통을 쌓고 두 작업이 **동시에** 가져가게 한다(아무 데도 보내지 않음). `SMOKE OK: no row sent twice, both passes got work`가 나와야 한다. 다르면 켜지 않는다.
- [ ] `.env.prod`에 `MAIL_FAKE`가 없다(운영 모드에서는 무시되지만 남겨 두지 않는다).
- [ ] 켠 뒤 시험 메일 1통, 그리고 관리자 화면 줄이 「메일 켜짐」이고 「메일 시험 모드」 안내가 **없는지** 확인.

### `.env.prod`에 넣을 값 (값은 이 문서에 적지 않는다)

```
SMTP_HOST=<메일 서버 주소>
SMTP_PORT=587
SMTP_SECURE=0
SMTP_USER=<메일 계정>
SMTP_PASS=<메일 비밀번호 또는 앱 비밀번호>
MAIL_FROM=STVISION 마인드맵 <보내는주소@도메인>
```

- 465 포트(바로 TLS)를 쓰는 서버면 `SMTP_PORT=465`, `SMTP_SECURE=1`. Gmail은 계정 비밀번호가 아니라 **앱 비밀번호**를 쓴다.
- 넣은 뒤 웹 서버를 다시 시작한다. 시작 로그에 `> mail on (<서버>:<포트>)`가 보이면 켜진 것이다(비밀번호는 찍지 않는다).
- 확인: 내 설정 → 「메일 알림」 → 「시험 메일 보내기」(사람당 10분에 1번, 쌓지 않고 바로 보냄). 실패하면 "보내지 못했어요: <짧은 이유>"가 보인다 — 「메일 서버 로그인 실패」면 계정·비밀번호, 「연결할 수 없음」·「응답 없음」이면 주소·포트·`SMTP_SECURE`·방화벽.
- 끄기: 두 키 중 하나를 지우고 다시 시작. 쌓여 있던 메일은 그대로 남고, 다시 켜면 그때 보낸다(보내기 직전에 계정·주소·멤버 여부·받기 설정을 다시 확인한다). 단 아침 일정 알림은 그날 안에만 보내고, 날짜가 지난 것은 보내지 않고 포기로 남긴다.

### 보내는 방식과 기록

- `mail_outbox` 테이블에 쌓고, 서버가 30초마다 최대 20통씩 보낸다. 실패하면 1분·5분·30분 뒤 다시 보내고 **4번째 실패면 포기**(`status = 'dead'`, `last_error`에 짧은 이유). 보낸 것·포기한 것은 30일 뒤 지운다.
- 관리자 화면 위쪽 줄: 「메일 켜짐 · 보낼 메일 n · 보냄 n · 포기 n」.
- 포기한 메일 보기: `select kind, to_addr, attempts, last_error, created_at from mail_outbox where status = 'dead' order by created_at desc limit 20;`
