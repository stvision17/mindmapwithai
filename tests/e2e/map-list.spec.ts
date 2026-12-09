import { expect, test, type Page } from "@playwright/test";
import { E2E_USERS } from "./seed";

type Cred = { username: string; password: string };
const unique = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const todayKst = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(new Date());

async function login(page: Page, u: Cred) {
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel("아이디").fill(u.username);
  await page.getByLabel("비밀번호").fill(u.password);
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.getByTestId("whoami")).toBeVisible();
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
}

async function newProject(page: Page): Promise<string> {
  const p = await page.request.post("/api/projects", { data: { name: unique("팀") } });
  expect(p.status()).toBe(201);
  return (await p.json()).project.id;
}

async function newMap(page: Page, projectId: string, title = unique("맵")): Promise<{ id: string; title: string }> {
  const res = await page.request.post("/api/maps", { data: { projectId, title, templateKey: "blank" } });
  expect(res.status()).toBe(201);
  return { id: (await res.json()).map.id as string, title };
}

test("create map from 브레인스토밍 template opens editor with template nodes", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  await page.goto(`/projects/${projectId}`);
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByRole("button", { name: "새로 만들기" }).click();
  await page.getByRole("menuitem", { name: "빈 맵" }).click();
  const dialog = page.getByRole("dialog", { name: "새 맵 만들기" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("맵 제목").fill("템플릿 테스트");
  await dialog.getByRole("radio", { name: /브레인스토밍/ }).check();
  await dialog.getByRole("button", { name: "만들기" }).click();
  await page.waitForURL(/\/maps\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId("collab-status")).toHaveAttribute("data-status", "connected", { timeout: 15_000 });
  const nodes = page.getByTestId("mind-node");
  await expect(nodes.filter({ hasText: "브레인스토밍 주제" })).toBeVisible();
  await expect(nodes.filter({ hasText: "아이디어" }).first()).toBeVisible();
  expect(await nodes.count()).toBeGreaterThan(3);
});

test("calendar view shows map on its created day and opens it on click", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const m = await newMap(page, projectId);
  await page.goto(`/projects/${projectId}?view=calendar`);
  const cell = page.locator(`[data-testid="calendar-day"][data-day="${todayKst()}"]`);
  await expect(cell).toHaveAttribute("data-today", "true");
  const entry = cell.getByTestId("calendar-entry").filter({ hasText: m.title }).and(page.locator('[data-kind="created"]'));
  await expect(entry).toContainText("🧠");
  await entry.click();
  await page.waitForURL(new RegExp(`/maps/${m.id}$`));
});

test("after editing, map appears as edited on today in calendar", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const m = await newMap(page, projectId);
  await page.goto(`/maps/${m.id}`);
  await expect(page.getByTestId("collab-status")).toHaveAttribute("data-status", "connected", { timeout: 15_000 });
  const root = page.locator('[data-testid="mind-node"][data-root="true"]');
  await root.click();
  await page.keyboard.press(" ");
  await page.keyboard.type("수정한 가지");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("collab-status")).toContainText("저장됨");

  const edited = page
    .locator(`[data-testid="calendar-day"][data-day="${todayKst()}"]`)
    .getByTestId("calendar-entry")
    .filter({ hasText: m.title })
    .and(page.locator('[data-kind="edited"]'));
  await expect(async () => {
    await page.goto(`/projects/${projectId}?view=calendar`);
    await expect(edited).toHaveCount(1, { timeout: 2000 });
  }).toPass({ timeout: 20_000 });
  await expect(edited).not.toContainText("🧠");
});

test("list view sorted by updated desc", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const a = await newMap(page, projectId, unique("먼저"));
  const b = await newMap(page, projectId, unique("나중"));
  // Renaming bumps updatedAt, so `a` becomes the most recently updated map.
  expect((await page.request.patch(`/api/maps/${a.id}`, { data: { title: `${a.title}-수정` } })).ok()).toBeTruthy();
  await page.goto(`/projects/${projectId}?view=list`);
  const rows = page.getByTestId("map-table-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText(a.title);
  await expect(rows.nth(1)).toContainText(b.title);
});

test("switching view keeps it in URL after reload", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  await newMap(page, projectId);
  await page.goto(`/projects/${projectId}`);
  await expect(page.getByTestId("map-view")).toHaveAttribute("data-view", "cards");
  const nav = page.getByRole("navigation", { name: "보기 방식" });
  await nav.getByRole("link", { name: "달력" }).click();
  await expect(page).toHaveURL(/view=calendar/);
  await page.reload();
  await expect(page.getByTestId("map-view")).toHaveAttribute("data-view", "calendar");
  await nav.getByRole("link", { name: "목록" }).click();
  await expect(page).toHaveURL(/view=list/);
  await page.reload();
  await expect(page.getByTestId("map-view")).toHaveAttribute("data-view", "list");
});

test("delete moves map to trash and restore returns it", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const m = await newMap(page, projectId);
  await page.goto(`/projects/${projectId}`);
  const card = page.getByTestId("map-card").filter({ hasText: m.title });
  await expect(card).toHaveCount(1);
  await card.getByRole("button", { name: "삭제" }).click();
  await card.getByRole("button", { name: "정말 삭제" }).click();
  await expect(page.getByTestId("map-card").filter({ hasText: m.title })).toHaveCount(0);

  await page.goto("/trash");
  const item = page.getByTestId("trash-item").filter({ hasText: m.title });
  await expect(item).toHaveCount(1);
  await item.getByRole("button", { name: "복구" }).click();
  await expect(item).toHaveCount(0);

  await page.goto(`/projects/${projectId}`);
  await expect(page.getByTestId("map-card").filter({ hasText: m.title })).toHaveCount(1);
});

test("map-only invitee sees map under 공유받은 맵", async ({ page, browser }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const m = await newMap(page, projectId);
  const inv = await page.request.post("/api/invites/map", { data: { mapId: m.id, username: E2E_USERS.bob.username, role: "viewer" } });
  expect(inv.ok()).toBeTruthy();

  const ctx = await browser.newContext();
  const bob = await ctx.newPage();
  await login(bob, E2E_USERS.bob);
  await bob.goto("/maps");
  const shared = bob.getByRole("region", { name: "공유받은 맵" });
  await expect(shared.getByText(m.title)).toBeVisible();
  await expect(bob.getByRole("region", { name: "내 맵" }).getByText(m.title)).toHaveCount(0);
  await shared.getByText(m.title).click();
  await bob.waitForURL(new RegExp(`/maps/${m.id}$`));
  await ctx.close();
});

test("route validation: folders, favorite and activity reject bad input", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const m = await newMap(page, projectId);
  expect((await page.request.get("/api/folders")).status()).toBe(400);
  expect((await page.request.get(`/api/folders?projectId=${projectId}`)).status()).toBe(200);
  expect((await page.request.put(`/api/maps/${m.id}/favorite`, { data: { on: "false" } })).status()).toBe(400);
  expect((await page.request.put(`/api/maps/${m.id}/favorite`, { data: { on: true } })).status()).toBe(200);
  expect((await page.request.put(`/api/maps/${m.id}/favorite`, { data: { on: false } })).status()).toBe(200);
  expect((await page.request.get("/api/maps/activity?from=2026-13-45&to=2026-13-46")).status()).toBe(400);
  expect((await page.request.get("/api/maps/activity?from=2026-01-01&to=2026-12-31")).status()).toBe(400);
  expect((await page.request.get("/api/maps/activity?from=2026-11-10&to=2026-11-01")).status()).toBe(400);
  expect((await page.request.get("/api/maps/activity?from=2026-11-01&to=2026-12-05")).status()).toBe(200);
});

test("filter by tag shows only tagged maps", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const a = await newMap(page, projectId, unique("태그있음"));
  const b = await newMap(page, projectId, unique("태그없음"));
  await page.goto(`/projects/${projectId}`);
  const card = page.getByTestId("map-card").filter({ hasText: a.title });
  await card.getByRole("button", { name: "태그·폴더 편집" }).click();
  const dialog = page.getByRole("dialog", { name: "태그·폴더 편집" });
  await dialog.getByLabel("태그").fill("기획, 급함");
  await dialog.getByRole("button", { name: "저장" }).click();
  await expect(page.getByTestId("map-card").filter({ hasText: a.title })).toContainText("#기획");

  await page.getByTestId("map-filters").getByRole("link", { name: "#기획" }).click();
  await expect(page).toHaveURL(/tag=/);
  await expect(page.getByTestId("map-card")).toHaveCount(1);
  await expect(page.getByTestId("map-card")).toContainText(a.title);
  // The filter also applies to the list and calendar views.
  await page.goto(`/projects/${projectId}?view=list&tag=${encodeURIComponent("기획")}`);
  await expect(page.getByTestId("map-table-row")).toHaveCount(1);
  await page.goto(`/projects/${projectId}?view=calendar&tag=${encodeURIComponent("기획")}`);
  const today = page.locator(`[data-testid="calendar-day"][data-day="${todayKst()}"]`);
  await expect(today.getByTestId("calendar-entry").filter({ hasText: a.title })).toHaveCount(1);
  await expect(today.getByTestId("calendar-entry").filter({ hasText: b.title })).toHaveCount(0);
});

test("favorites-only toggle", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const a = await newMap(page, projectId, unique("별표"));
  await newMap(page, projectId, unique("일반"));
  expect((await page.request.put(`/api/maps/${a.id}/favorite`, { data: { on: true } })).ok()).toBeTruthy();
  await page.goto(`/projects/${projectId}`);
  await expect(page.getByTestId("map-card")).toHaveCount(2);
  await page.getByRole("link", { name: "즐겨찾기만" }).click();
  await expect(page).toHaveURL(/fav=1/);
  await expect(page.getByTestId("map-card")).toHaveCount(1);
  await expect(page.getByTestId("map-card")).toContainText(a.title);
  await page.getByRole("link", { name: "즐겨찾기만" }).click();
  await expect(page.getByTestId("map-card")).toHaveCount(2);
});

test("create folder and move map into it then filter by folder", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const a = await newMap(page, projectId, unique("옮길맵"));
  await newMap(page, projectId, unique("그대로"));
  await page.goto(`/projects/${projectId}`);
  await page.getByRole("button", { name: "새 폴더" }).click();
  await page.getByLabel("폴더 이름").fill("자료");
  await page.getByRole("button", { name: "폴더 만들기" }).click();
  const folderChip = page.getByRole("group", { name: "폴더로 거르기" }).getByRole("link", { name: /자료/ });
  await expect(folderChip).toBeVisible();

  const card = page.getByTestId("map-card").filter({ hasText: a.title });
  await card.getByRole("button", { name: "태그·폴더 편집" }).click();
  const dialog = page.getByRole("dialog", { name: "태그·폴더 편집" });
  await dialog.getByLabel("폴더").selectOption({ label: "자료" });
  await dialog.getByRole("button", { name: "저장" }).click();
  await expect(dialog).toBeHidden();

  await folderChip.click();
  await expect(page).toHaveURL(/folder=/);
  await expect(page.getByTestId("map-card")).toHaveCount(1);
  await expect(page.getByTestId("map-card")).toContainText(a.title);
});

test("top bar search goes to maps page with results", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const a = await newMap(page, projectId, unique("검색대상"));
  await newMap(page, projectId, unique("다른맵"));
  await page.goto("/");
  await page.getByRole("searchbox", { name: "맵 검색" }).fill(a.title);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/maps\?query=/);
  await expect(page.getByRole("searchbox", { name: "맵 제목·태그 찾기" })).toHaveValue(a.title);
  await expect(page.getByTestId("map-card")).toHaveCount(1);
  await expect(page.getByTestId("map-card")).toContainText(a.title);
});
