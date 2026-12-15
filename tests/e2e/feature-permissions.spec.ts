import { expect, test, type Browser, type Page } from "@playwright/test";
import { E2E_USERS } from "./seed";

const unique = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const AI_OFF = "AI 기능 권한이 없어요. 관리자에게 요청하세요";
const MEETING_OFF = "회의 기능 권한이 없어요. 관리자에게 요청하세요";

async function login(page: Page, u: { username: string; password: string }) {
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel("아이디").fill(u.username);
  await page.getByLabel("비밀번호").fill(u.password);
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.getByTestId("whoami")).toBeVisible();
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
}

/** A fresh approved account: paid bundles all off (the seeded e2e users have them on and are shared by every spec). */
async function freshUser(browser: Browser) {
  const u = { username: unique("perm"), password: "perm-pass-1234" };
  const ctx = await browser.newContext();
  expect((await ctx.request.post("/api/account/signup", { data: { ...u, nickname: "권한" } })).status()).toBe(201);
  await ctx.request.post("/api/auth/sign-in/username", { data: { username: E2E_USERS.admin.username, password: E2E_USERS.admin.password } });
  const list = await (await ctx.request.get(`/api/admin/users?query=${u.username}`)).json();
  const id = list.users.find((x: { username: string }) => x.username === u.username).id as string;
  expect((await ctx.request.post(`/api/admin/users/${id}/approve`, { data: {} })).ok()).toBeTruthy();
  await ctx.close();
  return { ...u, id };
}

test("admin turns a user's paid bundles on and off with the row switches", async ({ page, browser }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  const u = await freshUser(browser);
  await login(page, E2E_USERS.admin);
  await page.goto(`/admin/users`);
  await page.getByLabel("검색", { exact: true }).fill(u.username);
  const row = page.getByTestId(`user-row-${u.username}`);
  const ai = row.getByRole("switch", { name: "AI 기능" });
  await expect(ai).toHaveAttribute("aria-checked", "false");
  await expect(row.getByRole("switch", { name: "웹 검색" })).toHaveAttribute("aria-checked", "false");
  await expect(row.getByRole("switch", { name: "회의" })).toHaveAttribute("aria-checked", "false");
  await expect(row.getByRole("switch", { name: "저장소 연결" })).toHaveAttribute("aria-checked", "false");

  await ai.click();
  await expect(ai).toHaveAttribute("aria-checked", "true");
  const stored = async () =>
    (await (await page.request.get(`/api/admin/users?query=${u.username}`)).json()).users.find((x: { id: string }) => x.id === u.id).features;
  await expect.poll(stored).toEqual({ ai: true, search: false, meeting: false, storage: false });

  // survives a reload; then off again
  await page.reload();
  await page.getByLabel("검색", { exact: true }).fill(u.username);
  await expect(row.getByRole("switch", { name: "AI 기능" })).toHaveAttribute("aria-checked", "true");
  await row.getByRole("switch", { name: "AI 기능" }).click();
  await expect(row.getByRole("switch", { name: "AI 기능" })).toHaveAttribute("aria-checked", "false");
  await expect.poll(stored).toEqual({ ai: false, search: false, meeting: false, storage: false });
});

test("without the bundles: AI buttons say why and open nothing; 새 회의 is off with the notice", async ({ page, browser }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  const u = await freshUser(browser);
  await login(page, u);
  const res = await page.request.post("/api/maps", { data: { title: unique("맵"), templateKey: "blank" } });
  expect(res.status()).toBe(201);
  const created = (await res.json()).map;
  const mapId = created.id as string;
  await page.goto(`/maps/${mapId}`);
  await expect(page.getByTestId("collab-status")).toHaveAttribute("data-status", "connected", { timeout: 15_000 });
  const root = page.locator('[data-testid="mind-node"][data-root="true"]');
  await root.click();

  const expand = page.getByRole("toolbar", { name: "노드 꾸미기" }).getByRole("button", { name: "AI 가지 늘리기" });
  await expect(expand).toHaveAttribute("aria-disabled", "true");
  await expect(expand).toHaveAttribute("title", new RegExp(AI_OFF));
  await expand.click({ force: true }); // aria-disabled: Playwright calls it not enabled, a person can still tap it
  await expect(page.getByTestId("editor-toast")).toHaveText(AI_OFF);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // the shortcut is refused the same way (no ready dialog)
  await root.click();
  await page.keyboard.press("q");
  await expect(page.getByTestId("editor-toast")).toHaveText(AI_OFF);
  await expect(page.getByTestId("ai-ready")).toHaveCount(0);

  // header 맵 요약 / 문서로 만들기
  await page.getByRole("button", { name: "AI 정리" }).click();
  await expect(page.getByTestId("map-ai-off")).toHaveText(AI_OFF);
  await expect(page.getByRole("menuitem", { name: "맵 요약" })).toHaveAttribute("aria-disabled", "true");

  // a direct API call is still refused by the server
  const direct = await page.request.post("/api/ai/summarize", { data: { mapId } });
  expect(direct.status()).toBe(403);
  expect((await direct.json()).code).toBe("FEATURE_OFF");

  // 새로 만들기: the meeting items are off with the reason, not links
  await page.goto("/maps");
  await page.getByRole("button", { name: "새로 만들기" }).click();
  const menu = page.getByRole("menu", { name: "새로 만들기" });
  await expect(page.getByTestId("meeting-off")).toHaveText(MEETING_OFF);
  await expect(menu.getByRole("menuitem", { name: "녹음으로 시작" })).toHaveAttribute("aria-disabled", "true");
  await expect(menu.locator("a[href]")).toHaveCount(0);
  // and the server refuses a meeting directly
  const meeting = await page.request.post("/api/meetings", { data: { projectId: created.projectId, title: unique("회의"), source: "live", attendees: [] } });
  expect(meeting.status()).toBe(403);
  expect((await meeting.json()).code).toBe("FEATURE_OFF");
  await page.goto("/meetings/new");
  await expect(page.getByTestId("meeting-off")).toHaveText(MEETING_OFF);
  await expect(page.getByRole("button", { name: "녹음 시작" })).toHaveCount(0);
});
