# 공유 설계 맵 · 디자인 적용 방식 · 테마 · 긴 글 가지화 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Per-branch edit stamps with a recent-edit highlight, an MCP endpoint so Claude CLI can read and edit maps as a `claude` account, the shared design map, white/dark/mix themes, six map layouts chosen per branch, and long-text → branches in AI 정리하기.

**Architecture:** The collab server (Hocuspocus) stamps `editedBy/editedKind/editedAt` onto nodes after every non-server transaction, so stamps never come from the browser. MCP runs inside the web process (`/mcp`, stateless Streamable HTTP, bearer token) and edits through a new `collab.editMap` direct connection whose stamps are kind `ai`. Layout becomes a recursive box-composition engine where each node's effective `layout` (own value or inherited) lays out its children.

**Tech Stack:** Next.js 16 custom server, Hocuspocus 4 + Yjs, Drizzle + Postgres (PGlite in tests), `@modelcontextprotocol/sdk` (1.32.x), d3-hierarchy, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-11-28-design-map-layouts-themes-design.md` (approved 2026-11-28). Parent spec `docs/spec.md` (§6.2 MCP).

## Global Constraints
- Worktree `E:\webServer\StvisionMindmap-p2`, branch `phase2-meeting`. No push, merge, deploy or prod DB change without the user's yes.
- Stamps are written only by the server. Stamped changes: node created, `text`, `note`, `parentId`, `order`. Not stamped: `collapsed`, `color`, `emoji`, `icon`, `link`, `imageUrl`, `checked`, `layout`, selection.
- `editedKind` is `"human" | "ai"`. AI apply (Q/W/E), meeting-map AI, and MCP are `ai`. A node with no stamp counts as human (protected).
- Recent = `editedAt` within **3 days**. Colours: ai = purple, human = orange. Hover shows "누가 · 언제".
- Layout kinds: `both`(양쪽 펼침), `right`(오른쪽 트리), `fishbone`(생선 가시), `org`(위→아래 조직도), `radial`(방사형), `flow`(업무 흐름). `both` and `radial` are root-only. Default for new maps = `right`; a root with no `layout` value = `both` (old maps look unchanged).
- Themes: `white | dark | mix`. `default` and `kids` → `white`. Mix = dark canvas, menus and sidebar light sky (연한 하늘). No kids-only large type or rounded mode.
- Long text = more than **80** characters or contains a newline.
- MCP: `/mcp`, `Authorization: Bearer <token>`, permissions = the token owner's. Rate limit **60 requests/min per token**; at most **500** branches per add_branches/create_map call. Token stored as SHA-256 hash only; shown once.
- Bot account: username `claude`, nickname `Claude`, role user (not admin).
- UI copy is Korean; code identifiers and comments English. Follow existing patterns (AppError codes, `requireUser`, `errorResponse`, CSRF on cookie routes).
- Library APIs (MCP SDK, Hocuspocus transaction origins) must be checked against current docs via `npx ctx7@latest` before use.

## Review Focus
1. A peer (old tab, malicious client) writes `editedBy`/`editedKind` itself → the server re-stamps that node with the writer's real identity (kind human). Test in Task 1.
2. Map open in nobody's browser while MCP edits it → the edit is stored and visible on next open. Test in Task 4.
3. Branch with an own layout under a parent with a different layout, deeply nested and collapsed → no overlapping boxes. Property test in Task 6.
4. User's last token deleted → that token's snapshots are gone and the token gets 401 at once (no cache). Test in Task 3.
5. Long node edited by a peer while the split preview is open → the title is not overwritten (only if the node still has the text the AI saw). Test in Task 9.

---

### Task 1: Server-side edit stamps

**Files:**
- Modify: `src/lib/mindmap/doc.ts` (NodeData, readNode, NODE_KEYS, initDoc)
- Create: `src/server/collab/stamps.ts`
- Modify: `src/server/collab/server.ts`, `src/server/runtime.ts` (CollabHandle type)
- Modify: `src/lib/mindmap/aiApply.ts` (mark AI writes)
- Modify: `src/components/mindmap/flowNodes.ts` (NODE_KEYS copy)
- Test: `tests/services/collab.test.ts`, `tests/unit/mindmap-doc.test.ts`, `tests/unit/aiApply.test.ts`

**Interfaces:**
- Produces: `NodeData` gains `editedBy: string | null`, `editedKind: "human" | "ai" | null`, `editedAt: number | null` (ms epoch), `layout: LayoutKind | null`; `export type LayoutKind = "both" | "right" | "fishbone" | "org" | "radial" | "flow"` in `doc.ts`. `initDoc(doc, rootText, opts?: { layout?: LayoutKind })` — callers creating new maps (createMap, templates) pass `{ layout: "right" }`.
- Produces: `AI_MARK = "aiMark"` (doc.ts) — a transient node key; `markAi(doc, id)` sets it. Every apply function in aiApply.ts calls `markAi` on each node it creates or whose text/note/parent/order it writes.
- Produces: `installStamper(doc: Y.Doc, identify: (origin: unknown) => { userId: string; kind: "human" | "ai" } | null): () => void` in `stamps.ts`; `STAMP_ORIGIN` symbol for its own writes.
- Produces on CollabHandle: `editMap(mapId: string, actor: { userId: string; kind: "ai" }, fn: (doc: Y.Doc) => void): Promise<void>` — opens a direct connection whose context carries the actor, runs `fn` in one transaction, persists like `replaceDocument` does, disconnects.

- [ ] **Step 1: Write failing tests**
  - `stamps a node created by a client with that user, kind human, and server time` — two-client collab helper (`tests/helpers/collab.ts`), client A adds a child; server doc node has `editedBy = A.userId`, `editedKind = "human"`, `editedAt` within 2 s of now.
  - `stamps text, note, move and reorder but not collapsed or color` — after a `collapsed`/`color` change the stamp is unchanged.
  - `a client that forges editedBy/editedKind is re-stamped with its own identity`.
  - `aiMark from a client yields kind ai and the mark is removed`.
  - `editMap stamps kind ai with the actor and persists when no client is connected` — load map with zero connections, `editMap`, then read `map.ydoc` from DB and find the stamped node.
  - `readNode tolerates bad stamp/layout values` — non-string editedBy → null, unknown layout → null, editedKind other than human/ai → null.
- [ ] **Step 2: Run** `npx vitest run tests/services/collab.test.ts tests/unit/mindmap-doc.test.ts` — Expected: new tests FAIL.
- [ ] **Step 3: Implement.** Attach the stamper in `afterLoadDocument` (detach on unload). It observes `nodes` deeply; for a transaction whose origin is not `STAMP_ORIGIN`, collect node ids created or with a stamped key (or a forged `edited*` key, or `aiMark`) changed, then in a follow-up transaction with origin `STAMP_ORIGIN` write the stamp and delete `aiMark`. `identify(origin)`: a client `Connection` → its `context.userId`, kind human (ai if `aiMark` present); a direct connection whose context has `actor` → that actor; anything else (load, version restore) → null = no stamp. Verify how Hocuspocus 4 passes the origin for client messages and direct-connection transactions (ctx7 / source in `node_modules/@hocuspocus/server`); record the finding in the report.
- [ ] **Step 4: Run** the same tests plus `npm test` and `npm run typecheck` — Expected: all PASS.
- [ ] **Step 5: Commit** `feat(collab): server-side per-branch edit stamps`

### Task 2: Recent-edit highlight

**Files:**
- Create: `src/app/api/maps/[id]/people/route.ts`
- Modify: `src/components/mindmap/MapEditor.tsx`, `MindNode.tsx`, `editorContext.ts`, `flowNodes.ts`, `src/app/globals.css` (tokens `--edit-ai`, `--edit-human`)
- Create: `src/lib/mindmap/recent.ts`
- Test: `tests/unit/recent.test.ts`, `tests/services/maps.test.ts`, `tests/e2e/editor.spec.ts`

**Interfaces:**
- Consumes: Task 1 stamp fields.
- Produces: `recentMark(node: NodeData, now: number): "ai" | "human" | null` (null when unstamped or older than `RECENT_MS = 3 * 24 * 3600_000`).
- Produces: `GET /api/maps/[id]/people` → `{ people: { id: string; nickname: string }[] }` — the map's project members, map members, and anyone who stamped a node in it; requires `view`.

- [ ] **Step 1: Failing tests** — `recentMark` boundary (exactly 3 days → null, 3 days − 1 ms → mark); people route 403 for a non-member and lists members' nicknames; e2e `최근 수정 toggle outlines a just-edited branch orange and shows the tooltip` (toggle button `최근 수정`, `data-recent="human"` on the node, hover title contains the nickname).
- [ ] **Step 2: Run** them — FAIL.
- [ ] **Step 3: Implement.** Toolbar toggle 「최근 수정」 (off by default, remembered in localStorage per browser); marked nodes get an outline in `--edit-ai` (purple) or `--edit-human` (orange) and a `title` "닉네임 · n분 전/n시간 전/n일 전". Unknown user id → "알 수 없는 사용자".
- [ ] **Step 4: Run** unit + service + `npx playwright test tests/e2e/editor.spec.ts` — PASS.
- [ ] **Step 5: Commit** `feat(editor): recent-edit highlight`

### Task 3: API tokens, bot account, settings UI

**Files:**
- Modify: `src/server/db/schema.ts`; Create migration `drizzle/0004_*.sql` via `npm run db:generate`
- Create: `src/server/services/apiTokens.ts`
- Create: `src/app/api/account/tokens/route.ts`, `src/app/api/account/tokens/[id]/route.ts`
- Create: `src/app/(app)/settings/TokensSection.tsx`; Modify `src/app/(app)/settings/page.tsx`
- Create: `scripts/create-bot.ts`; Modify `package.json` (`create-bot`, `create-bot:prod`)
- Test: `tests/services/apiTokens.test.ts`

**Interfaces:**
- Produces tables: `api_token(id, user_id → user cascade, name text, token_hash text unique, prefix text, created_at, last_used_at null)`, `mcp_snapshot(token_id → api_token cascade, map_id → map cascade, outline jsonb, read_at, PK(token_id, map_id))`. Task 5 adds its own migration for themes.
- Produces: `issueToken(db, userId, name): Promise<{ id: string; token: string }>` (token = `smm_` + 32 random bytes base64url; at most **5** per user → `AppError("LIMIT")`); `listTokens(db, userId)` (no hash); `deleteToken(db, userId, id)`; `resolveToken(db, token): Promise<{ tokenId: string; userId: string } | null>` — looks up by hash on every call (no cache), refuses users not `active`, banned, or `mustChangePassword`; updates `last_used_at` at most once a minute.
- Produces: `scripts/create-bot.ts` — creates (or finds) active user `claude` / nickname `Claude` / role user with a random unusable password, issues one token named `Claude Code`, prints it once.

- [ ] **Step 1: Failing tests** — issue/list/delete; 6th token → LIMIT; `resolveToken` null for deleted token, banned user, wrong token; deleting a token removes its `mcp_snapshot` rows; hash stored, never the token.
- [ ] **Step 2: Run** `npx vitest run tests/services/apiTokens.test.ts` — FAIL.
- [ ] **Step 3: Implement** service, routes (cookie session + CSRF like other account routes), settings section 「Claude CLI 연결」: list (name, prefix, created, last used, 삭제), 「토큰 만들기」 shows the token once with a copy button and the command `claude mcp add --transport http mindmap <origin>/mcp --header "Authorization: Bearer <token>"`.
- [ ] **Step 4: Run** tests, `npm run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(mcp): personal API tokens and bot account script`

### Task 4: MCP endpoint and tools

**Files:**
- Create: `src/server/mcp/handler.ts` (HTTP entry, auth, rate limit), `src/server/mcp/tools.ts` (tool definitions), `src/server/mcp/mapOps.ts` (doc-level operations, pure over Y.Doc)
- Modify: `server.ts` (route `/mcp` before Next), `package.json` (add `@modelcontextprotocol/sdk`)
- Test: `tests/services/mcp.test.ts`, `tests/unit/mcpMapOps.test.ts`

**Interfaces:**
- Consumes: `resolveToken` (Task 3), `collab.editMap` and `getLiveState` (Task 1), `getMapAccess`/`can`, `listProjectsForUser`, `listMaps`, `createMap`, `ensurePersonalProject`, `canCreateMapInProject`, `insertVersion`, `parseOutline` (outline.ts).
- Produces tools (names exact): `list_projects()`, `list_maps({ projectId? })`, `read_map({ mapId })`, `map_changes({ mapId })`, `add_branches({ mapId, parentId, outline })`, `update_branch({ mapId, id, text?, note? })`, `move_branch({ mapId, id, newParentId, index? })`, `delete_branch({ mapId, id })`, `create_map({ projectId | "personal", title, outline? })`.
- `read_map` returns JSON `{ mapId, title, rootId, nodes: [{ id, parentId, depth, text, note, layout, editedBy, editedByName, editedKind, editedAt }] }` in pre-order, and also saves the snapshot (so a following `map_changes` reports only later edits).
- `map_changes` returns `{ firstRead: true, nodes }` on first call, else `{ added, updated, moved, deleted }` (moved = only the moved node, not its descendants) and replaces the snapshot. Snapshot shape `Record<id, { text, note, parentId, order }>`.
- `delete_branch` first inserts a version labelled `Claude 삭제 전`, then deletes the subtree.

- [ ] **Step 1: Failing tests** — unit: `diffSnapshots(prev, next)` added/updated/moved/deleted, moved subtree reports only its top; outline parse of 3 levels; 501 branches → error. Service (real HTTP server on a random port with the MCP SDK client): no/invalid bearer → 401; request with a foreign `Origin` header → 403; viewer token → `add_branches` refused; editor token adds branches and they carry `editedKind = "ai"`; 61st request in a minute → rate-limited error; `delete_branch` creates the version; `create_map("personal")` creates a map whose root layout is `right` and whose outline branches carry `editedKind = "ai"` (create the map, then fill it through `collab.editMap`).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Stateless Streamable HTTP (no session id), a fresh server + transport per request (check the SDK's current API with ctx7). Map errors to tool errors with Korean messages; never leak stack traces.
- [ ] **Step 4: Run** tests, typecheck, and a manual smoke: `claude mcp add` against the e2e server then `read_map` on a seed map — record output in the report.
- [ ] **Step 5: Commit** `feat(mcp): /mcp endpoint with map tools`

### Task 5: Themes white / dark / mix

**Files:**
- Modify: `src/server/db/schema.ts:32` (`enum: ["white", "dark", "mix"]`, default `"white"`); migration `UPDATE "user" SET theme='white' WHERE theme IN ('default','kids')` + new default
- Modify: `src/app/globals.css` (replace `default`/`kids` blocks with `white`, `dark`, `mix`), `src/app/layout.tsx` (fallback `white`, `themeColor` per theme), `src/components/shell/ThemeSwitch.tsx`, `src/app/api/account/profile/route.ts`, `src/server/services/accounts.ts` (validation)
- Modify: `src/components/mindmap/MapEditor.tsx` (`useTypeScale` no longer needs kids), `nodeVisuals.ts`
- Test: `tests/services/profile.test.ts`, `tests/services/schema.test.ts`, `tests/e2e/screens.spec.ts`

**Interfaces:**
- Produces: `type Theme = "white" | "dark" | "mix"`; options 화이트 / 다크 / 믹스 with hints. Mix tokens: canvas/background dark (as dark), `--sidebar`, `--popover`, menu/card surfaces light sky (start from `#e0f2fe` family; use the preview artifact as reference), text on them dark.

- [ ] **Step 1: Failing tests** — profile accepts the three values and rejects `kids`; migration maps `kids`→`white` (PGlite); e2e: each theme renders `html[data-theme=…]`, dark canvas background is dark, mix sidebar background is light (computed style luminance check).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** drizzle-kit will not generate the `UPDATE` for a text enum: hand-write it in the migration SQL. Every node colour token (`branch-1…6`, presence) must keep contrast on dark.
- [ ] **Step 4: Run** tests + `npx playwright test tests/e2e/screens.spec.ts` — PASS. Send screenshots of the three themes to the user.
- [ ] **Step 5: Commit** `feat(theme): white, dark and mix themes`

### Task 6: Layout engine (pure)

**Files:**
- Create: `src/lib/mindmap/layouts/index.ts` (entry, inheritance, composition), one file per kind under `src/lib/mindmap/layouts/`
- Keep `src/lib/mindmap/layout.ts` exporting `layoutTree` as a thin wrapper until Task 7 switches callers
- Test: `tests/unit/layouts.test.ts`

**Interfaces:**
- Produces: `effectiveLayout(node: TreeNode, isRoot: boolean): LayoutKind | null` — the node's own value if valid for its position (`both`/`radial` only on root), else null; the root with null counts as `both`.
- **Regions:** a region = an owner node (the root, or a node with a valid own layout) plus its descendants down to, not including, the next node with its own valid layout. The owner's kind lays out the **whole region** (shapes are multi-level: e.g. `flow` puts the owner's children on a spine and grandchildren in arrow rows), and each nested region is placed as an opaque box (its owner node is a member of the outer region; its subtree box comes from laying out the nested region first). Each shape is `layoutRegion(owner: TreeNode, ctx): RegionBox` in its own file.
- Produces: `layoutMap(tree: TreeNode, opts: LayoutOpts): { positions: Record<string, { x: number; y: number; w: number; h: number }>; edges: EdgeSpec[] }` — `x,y` = top-left; the root box is at (0,0).
- `EdgeSpec = { from: string; to: string; style: "curve" | "elbow" | "straight" | "arrow"; fromSide: Side; toSide: Side }`, `Side = "left" | "right" | "top" | "bottom"`.
- Algorithm: post-order over regions — inner regions first, giving a bounding box per nested region; the outer owner's kind places members and those boxes. Collapsed nodes have no visible children.
- Shapes: `right` children stacked vertically to the right; `org` children in a row below; `fishbone` a horizontal spine to the right with children alternating above/below; `flow` (root/branch left; level-1 under it stacked down a vertical spine; each level-1's children in a left→right row with `arrow` edges between consecutive steps; deeper levels as vertical lists under each step); `both` old alternate right/left; `radial` children around the root by angle with subtrees pushed outward until no overlap.

- [ ] **Step 1: Failing tests**
  - `both reproduces the old layoutTree positions` for 3 fixed trees (compare against the old function kept in the test file).
  - `no two node boxes overlap` — for every kind as root kind, 50 seeded random trees (up to 120 nodes, depth 5, random own layouts on non-root nodes, random collapsed) → pairwise box intersection is empty (gap ≥ 0).
  - `a branch's own layout applies to it and below; a deeper own layout wins`.
  - `a depth-1 node inheriting flow lays its children out in one row` (region rule, not per-node kind).
  - `both/radial on a non-root node are ignored (inherit)`.
  - `flow: steps of a level-1 item are in one row left→right in sibling order, with arrow edges between neighbours`.
- [ ] **Step 2: Run** `npx vitest run tests/unit/layouts.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS; also time a 1000-node tree (< 50 ms on this PC) and record it.
- [ ] **Step 5: Commit** `feat(layout): per-branch layout engine with six shapes`

### Task 7: Swap the editor onto the layout engine (all maps still `both`)

**Files:**
- Modify: `src/components/mindmap/MapEditor.tsx`, `flowNodes.ts`, `MindNode.tsx` (handles per side), edge component(s) for the four edge styles; `src/lib/mindmap/layout.ts` (remove `layoutTree` once unused)
- Modify: `src/lib/mindmap/doc.ts` `reorderSibling` comment; the editor passes ±2 only when the parent's region kind is `both`
- Test: `tests/unit/flowNodes.test.ts`, existing e2e suite

**Interfaces:**
- Consumes: `layoutMap` (Task 6).
- Behaviour unchanged for every existing map: keyboard arrow navigation, drag-and-drop drop targets and Alt+↑/↓ reorder follow box geometry instead of `side`.

- [ ] **Step 1: Failing test** — `flowNodes` builds nodes from `{x,y,w,h}` positions and edges from `EdgeSpec`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`, `npm run typecheck`, `npx playwright test` (whole suite) — all PASS with no e2e test changed.
- [ ] **Step 5: Commit** `refactor(editor): draw maps with the region layout engine`

### Task 8: Choose a layout per branch; new maps default to 오른쪽 트리

**Files:**
- Modify: `NodeMenu.tsx`, `NodeToolbar.tsx`, `MapEditor.tsx`, `ExportMenu.tsx` if needed
- Modify: `src/server/services/maps.ts`, `src/lib/mindmap/templates.ts` (new maps `initDoc(..., { layout: "right" })`)
- Test: `tests/e2e/editor.spec.ts`, `tests/e2e/export.spec.ts`, e2e seed

**Interfaces:**
- Produces: node menu 「디자인 적용 방식」 with 양쪽 펼침, 오른쪽 트리, 생선 가시, 위→아래 조직도, 방사형, 업무 흐름 (양쪽 펼침·방사형 shown only on the root) and 「위 디자인 따르기」 on a non-root node that has its own layout. Writes the node's `layout` key (unstamped).
- Authoritative: new maps are `right`. Existing e2e tests that assume alternating sides either use a seed map with no layout value or are updated to `right` expectations — say which in the report.

- [ ] **Step 1: Failing tests** — e2e: new map root shows children to the right (all children x > root x); choose 업무 흐름 on root → level-2 nodes of the first item share a y and increase in x; set 조직도 on a level-2 branch → only its descendants go below it; 「위 디자인 따르기」 restores; old seed map (no layout) still alternates sides; PNG export of a flow map succeeds and its size covers all nodes.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`, `npx playwright test` (whole suite) — PASS. Send the user screenshots of all six shapes on one sample map.
- [ ] **Step 5: Commit** `feat(editor): choose a map layout per branch`

### Task 9: Long text → branches (AI 정리하기)

**Files:**
- Modify: `src/server/ai/branch.ts` (split prompt + schema), `src/server/ai/service.ts`, `src/server/ai/fake.ts`
- Modify: `src/lib/mindmap/aiApply.ts` (`applySplit`), `src/components/mindmap/AiPreviewDialog.tsx`, `MapEditor.tsx`
- Test: `tests/unit/aiApply.test.ts`, `tests/services/ai.test.ts`, `tests/e2e/ai.spec.ts`

**Interfaces:**
- Produces: `isLongText(text: string): boolean` (> 80 chars or contains `\n`) in `src/lib/mindmap/editRules.ts`.
- Produces: organize result variant `{ feature: "organize"; mode: "split"; title: string; items: { depth: number; text: string }[]; from: string }` (title ≤ 30 chars, 1–30 items, depth 0–2). Same feature key and model setting as organize.
- Produces: `applySplit(doc, nodeId, r: { title; items; from }): string[]` — adds children in pre-order; sets text = title and note = `withOriginal(note, from)` only if the node text still equals `from`; marks AI (Task 1). Returns new ids.
- Multi-select W: each selected long node gets its own call, run one at a time (max 10), one combined preview, applied in one transaction; short nodes in the selection use the existing organize behaviour.

- [ ] **Step 1: Failing tests** — `isLongText` (80 chars → false, 81 → true, newline → true); `applySplit` writes title + `원문:` note; `applySplit` leaves the title when a peer changed the text (Review Focus 5) but still adds children; service: long node → split prompt used (fake AI), result schema rejects 31 items; e2e with `AI_FAKE=1`: long node + W → preview → 적용 → children appear, node text shortened.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`, `npx playwright test tests/e2e/ai.spec.ts` — PASS.
- [ ] **Step 5: Commit** `feat(ai): long text becomes branches in 정리하기`

### Task 10: Shared design map content and seed script

**Files:**
- Create: `docs/design-map/outline.md` (the map's starting content: 기능 → 상태(완료/진행/예정) → 세부, from `docs/spec.md`, the 2A plan and this plan)
- Create: `scripts/seed-design-map.ts`; Modify `package.json` (`seed-design-map`, `seed-design-map:prod`)
- Test: `tests/services/seedDesignMap.test.ts`

**Interfaces:**
- Consumes: `createMap`, `ensurePersonalProject`, map-member invite service, `fromOutline`/`parseOutline`, `initDoc(..., { layout: "right" })`.
- Produces: `seedDesignMap(db, { ownerUsername, botUsername = "claude", title = "StvisionMindmap 설계", outlinePath })` — creates the map in the owner's personal space if no map with that title exists there (idempotent), adds the bot as map editor, fills it from the outline directly (unstamped, so the map does not start all purple). Prints the map URL.

- [ ] **Step 1: Failing tests** — creates once, second run is a no-op; bot can edit (getMapAccess edit); outline levels become branches.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement**; write `outline.md` in plain Korean.
- [ ] **Step 4: Run** tests — PASS. Dev smoke: run against the e2e DB, then `read_map` via MCP.
- [ ] **Step 5: Commit** `feat(design-map): seed script and starting outline`

Running `create-bot:prod`, `db:migrate:prod`, `seed-design-map:prod`, deploying, and registering the MCP server in this PC's Claude Code are production actions: ask the user first (after the final review).

---

## After this plan
- Amend the 2A plan's Task 7 (meeting AI) and Task 8 (pages) for spec §2.7 (meeting map grows every 5 min, light-red out-of-context branches with reason in note, protection by `editedKind`, re-organize with transcript context, final pass after diarization) before resuming 2A at Task 4.
- Update `docs/spec.md` (§6.2 moved forward, themes, layouts) in the final task of whichever plan finishes first.
