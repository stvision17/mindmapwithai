# mindmapwithai

**Turn a meeting into a mind map your whole team can edit.**

A self-hosted mind map service for small teams. Edit the same map together in real time, let Claude expand and tidy your branches, and record a meeting in the browser to get a transcript, a report and a meeting map when it ends.

[Quick start](#quick-start) · [Features](#features) · [한국어 소개](#한국어-소개) · [License](#license)

---

## Features

| | What you can do |
|---|---|
| **Projects** | Group maps, schedules and meetings in a project. Give people owner, editor or viewer access by username or invite link. |
| **Live co-editing** | Edit one map with several people at once. Changes sync instantly, and the editor works on a 10-inch tablet. |
| **Claude assist** | Select a branch and ask Claude to expand it, reorganize it, summarize it or write it up as a document. |
| **Meeting minutes** | Record in the browser. A local speech-to-text service transcribes as you talk and labels speakers. When the meeting ends, Claude writes the report and draws the meeting map. |
| **Export** | Save meeting reports as Word, PowerPoint, Markdown or Hangul files. |
| **Read-only links** | Share one map or one meeting with someone who has no account. Links expire after 1 day by default, 7 days at most. |
| **MCP server** | Create an API token and let MCP clients such as Claude Code read and edit your maps. |
| **Admin** | Approve sign-ups, suspend accounts, and set AI usage and recording limits. |

### Where your data stays

- Maps, accounts and recordings live on your own server and PostgreSQL database.
- Speech-to-text runs on your own GPU machine (faster-whisper). Audio is not sent to a cloud transcription service.
- Text you hand to Claude (a branch, a transcript) goes to the Anthropic API. Without an API key, AI features stay off.

---

## Quick start

You need Node.js 20.9 or later and a PostgreSQL database.

```bash
npm install
cp .env.example .env        # set DATABASE_URL, BETTER_AUTH_SECRET, APP_URL
npm run db:migrate
npm run create-admin        # creates the first administrator
npm run dev                 # open http://localhost:9094
```

For production, run `npm run build` and then `npm start`. On Windows, `start-prod.cmd` does the same with `.env.prod`.

### Environment

| Key | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL connection string |
| `BETTER_AUTH_SECRET` | yes | Random string of 32+ characters for sessions and live-editing tokens |
| `APP_URL` | yes | Public URL of the app, without a trailing slash |
| `ANTHROPIC_API_KEY` | no | Turns on the Claude features |
| `TRUSTED_PROXY_IPS` | no | Reverse proxy addresses whose `X-Forwarded-For` header is trusted |
| `MEETINGS_ENABLED`, `STT_URL`, `STT_SECRET` | no | Meeting minutes and the speech-to-text service (off by default) |

`.env.example` and `docs/RUNBOOK.md` list every key and the checklist for turning meetings on.

### Meeting transcription (optional)

The `stt/` folder holds the speech-to-text service. It is tuned for Korean speech and needs a Windows PC with an NVIDIA GPU, Python and ffmpeg.

1. Run `stt/start-stt.cmd`. The first run creates a virtual environment from `stt/requirements.txt`.
2. The service listens on `127.0.0.1:9095`.
3. Give the web server and the service the same `STT_SECRET`, then set `MEETINGS_ENABLED=1`.

### Dedicated database (optional)

`deploy/db/` has a Docker Compose setup for PostgreSQL with a daily backup. See `deploy/db/README.md`.

---

## Built with

Next.js 16 · React · TypeScript · PostgreSQL + Drizzle ORM · Better Auth · Yjs + Hocuspocus · React Flow · Anthropic SDK · MCP SDK
Speech-to-text: Python · FastAPI · faster-whisper · SpeechBrain

## Development

```bash
npm run typecheck
npm run lint
npm test          # unit and service tests (Vitest)
npm run e2e       # browser tests (Playwright) with .env.e2e: test database, fake AI and STT
```

Design documents (Korean): `docs/spec.md`, `docs/plan.md`.

## Project status

The service has been running inside one company since November 2026, and we are opening it up now. Issues and pull requests are welcome.

---

## 한국어 소개

**회의가 끝나면, 팀이 함께 고칠 수 있는 마인드맵이 남습니다.**

작은 팀을 위한 자체 호스팅 마인드맵 서비스입니다. 같은 맵을 여러 명이 실시간으로 편집하고, Claude에게 가지 정리를 맡기고, 브라우저로 회의를 녹음하면 받아쓰기·회의록·회의 맵이 만들어집니다.

### 할 수 있는 일

- **프로젝트로 묶기**: 맵·일정·회의를 프로젝트 단위로 모으고, 소유자·편집자·보기 권한으로 공유합니다.
- **실시간 함께 편집**: 여러 명이 같은 맵을 동시에 고칩니다. 10인치 태블릿에서도 편집할 수 있습니다.
- **Claude 도우미**: 가지를 골라 확장·정리·요약·문서화를 요청합니다.
- **회의록**: 웹에서 녹음하면 자체 서버의 음성 인식이 실시간으로 받아쓰고 화자를 구분합니다. 회의가 끝나면 Claude가 회의록과 회의 맵을 만듭니다.
- **내보내기**: 회의록을 Word·PPT·Markdown·한글 파일로 저장합니다.
- **보기 전용 링크**: 계정 없는 사람에게 맵이나 회의 하나를 보여줍니다. 기본 1일, 최대 7일 뒤 만료됩니다.
- **MCP 서버**: API 토큰을 만들어 Claude Code 같은 MCP 클라이언트에서 맵을 읽고 고칩니다.
- **관리자 기능**: 가입 승인, 계정 정지, AI 사용량·녹음 시간 한도를 설정합니다.

### 데이터는 어디에 있나요

- 맵·계정·녹음 파일은 직접 운영하는 서버와 PostgreSQL에 저장됩니다.
- 음성 인식은 직접 운영하는 GPU 장비에서 돌아갑니다. 녹음을 외부 받아쓰기 서비스로 보내지 않습니다.
- Claude에게 맡긴 내용(가지, 받아쓴 글)은 Anthropic API로 전송됩니다. API 키가 없으면 AI 기능은 꺼져 있습니다.

설치 방법은 위의 [Quick start](#quick-start)를 참고하세요.

---

## License

[Apache License 2.0](LICENSE) © 2026 STVISION
