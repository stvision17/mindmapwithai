# mindmapwithai

A self-hosted, collaborative mind map web service with Claude-assisted organizing and meeting minutes.

- **Projects and sharing** — maps, schedules and meetings live in projects with owners, editors and viewers; invite by username or link, or share a read-only temporary link.
- **Real-time co-editing** — several people edit the same map at once (Yjs + Hocuspocus), and it is built to work on 10-inch tablets.
- **AI assist (Claude)** — expand a branch, reorganize branches, summarize and turn a map into a document.
- **Meeting minutes** — record in the browser, transcribe live with a local speech-to-text service (faster-whisper, speaker separation), then let Claude turn the transcript into a report and a meeting map. Export to Word, PowerPoint, Markdown and Hangul.
- **MCP server** — users can create API tokens so MCP clients can read and edit their maps.

Stack: Next.js 16, React, TypeScript, PostgreSQL (Drizzle ORM), Better Auth, Yjs/Hocuspocus, React Flow; the STT service is Python (FastAPI, faster-whisper, SpeechBrain) on an NVIDIA GPU.

> Status: in use internally at one company. The operations notes in `docs/RUNBOOK.md` describe that Windows-based deployment; adapt the addresses and paths to your own.

---

## 소개 (한국어)

생각을 정리하고 함께 관리하기 위한 자체 호스팅 마인드맵 웹 서비스입니다.

- 프로젝트 단위로 마인드맵·일정·회의를 묶고, 소유자·편집자·보기 권한으로 공유합니다. 로그인 없이 보는 임시 링크도 만들 수 있습니다.
- 여러 명이 같은 맵을 실시간으로 함께 편집합니다(태블릿 지원).
- Claude가 가지 확장, 가지 정리, 요약, 문서화를 돕습니다.
- 웹에서 녹음 → 로컬 STT로 실시간 받아쓰기(화자 구분) → Claude 정리로 회의록과 회의 맵을 만듭니다. Word·PPT·Markdown·한글로 내보냅니다.
- MCP 서버를 제공해 API 토큰으로 MCP 클라이언트에서 맵을 읽고 고칠 수 있습니다.

## Getting started

Requirements: Node.js 20.9+ (Next.js 16), PostgreSQL. Optional: an Anthropic API key for AI features; an NVIDIA GPU, Python and ffmpeg for meeting transcription.

```bash
npm install
cp .env.example .env        # set DATABASE_URL, BETTER_AUTH_SECRET, APP_URL
npm run db:migrate
npm run create-admin        # first administrator account
npm run dev                 # http://localhost:9094
```

Production build: `npm run build`, then `npm start` (or `start-prod.cmd` on Windows, which reads `.env.prod`).

### Environment

See `.env.example`. The main keys:

| Key | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `BETTER_AUTH_SECRET` | Long random string for sessions and real-time tokens |
| `APP_URL` | Public URL of the app, no trailing slash |
| `ANTHROPIC_API_KEY` | Optional; without it AI requests are refused |
| `TRUSTED_PROXY_IPS` | Reverse proxy addresses whose `X-Forwarded-For` is trusted |
| `MEETINGS_ENABLED`, `STT_URL`, `STT_SECRET` | Meeting minutes and the STT service (off by default) |

The full list and the meeting launch checklist are in `docs/RUNBOOK.md`.

### Meeting transcription service (optional)

`stt/` holds the speech-to-text service. On a Windows PC with an NVIDIA GPU, run `stt/start-stt.cmd`: it creates a virtual environment from `stt/requirements.txt` and listens on `127.0.0.1:9095`. Set the same `STT_SECRET` for the web server and the service.

### Database server (optional)

`deploy/db/` has a Docker Compose setup for a dedicated PostgreSQL with daily backups. See `deploy/db/README.md`.

## Development

```bash
npm run typecheck
npm run lint
npm test          # Vitest
npm run e2e       # Playwright, uses .env.e2e (test database, fake AI and STT)
```

Design notes: `docs/spec.md` (Korean) and `docs/plan.md`.

## License

[Apache License 2.0](LICENSE) © 2026 STVISION
