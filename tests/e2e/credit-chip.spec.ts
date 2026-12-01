import { expect, test, type Browser, type Page } from "@playwright/test";
import path from "node:path";
import { E2E_USERS } from "./seed";

// The top-bar AI credit chip. The e2e server runs with AI_FAKE=1; the DB is shared by parallel
// workers, so each test uses a fresh user and never asserts the shared 총 or the tone.
// CREDIT_SHOTS=<dir> also saves chip + popover screenshots in the three themes there.

const unique = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

async function freshUser(browser: Browser) {
  const u = { username: unique("crd"), password: "credit-pass-1" };
  const ctx = await browser.newContext();
  await ctx.request.post("/api/account/signup", { data: { ...u, nickname: "김민지" } });
  await ctx.request.post("/api/auth/sign-in/username", { data: { username: E2E_USERS.admin.username, password: E2E_USERS.admin.password } });
  const list = await (await ctx.request.get(`/api/admin/users?query=${u.username}`)).json();
  const id = list.users.find((x: { username: string }) => x.username === u.username).id;
  await ctx.request.post(`/api/admin/users/${id}/approve`, { data: {} });
  await ctx.close();
  return u;
}

async function login(page: Page, u: { username: string; password: string }) {
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel("아이디").fill(u.username);
  await page.getByLabel("비밀번호").fill(u.password);
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.getByTestId("whoami")).toBeVisible();
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
}

const chip = (page: Page) => page.getByTestId("credit-chip");
const popover = (page: Page) => page.getByRole("dialog", { name: "AI 크레딧 사용량" });

/** A 검색 node's expand (Sonnet + 2 fake web searches ≈ $0.02, so 내 shows at least ₩1). */
async function searchExpand(page: Page) {
  const res = await page.request.post("/api/maps", { data: { title: unique("크레딧맵"), templateKey: "blank" } });
  const mapId = (await res.json()).map.id as string;
  await page.goto(`/maps/${mapId}`);
  await expect(page.getByTestId("collab-status")).toHaveAttribute("data-status", "connected", { timeout: 15_000 });
  const nodes = page.getByTestId("mind-node");
  const nodeText = page.getByRole("textbox", { name: "노드 텍스트" });
  await page.locator('[data-testid="mind-node"][data-root="true"]').click();
  await page.keyboard.press(" ");
  await expect(nodeText).toBeFocused();
  await page.keyboard.type("AI 뉴스 검색");
  await page.keyboard.press("Enter");
  await expect(nodeText).toHaveCount(0);
  const target = nodes.filter({ hasText: "AI 뉴스 검색" });
  await target.click();
  await page.keyboard.press("q");
  const dialog = page.getByRole("dialog", { name: "AI 가지 늘리기" });
  await dialog.getByRole("button", { name: "실행" }).click();
  await expect(dialog.getByTestId("expand-idea")).toHaveCount(5);
  return { mapId, nodeId: (await target.getAttribute("data-node-id"))! };
}

test("a normal user sees 한도 / 총 / 내 in won, and 내 refreshes after an AI action", async ({ page, browser }) => {
  test.setTimeout(90_000);
  const u = await freshUser(browser);
  await login(page, u);

  await expect(chip(page)).toBeVisible();
  await expect(chip(page)).toContainText(/AI ₩[\d,]+ \/ (₩[\d,]+|한도 없음)/);
  await expect(chip(page)).toContainText("내 ₩0");

  await chip(page).click();
  await expect(chip(page)).toHaveAttribute("aria-expanded", "true");
  const pop = popover(page);
  await expect(pop).toBeVisible();
  await expect(pop).toContainText(/이번 달 AI 크레딧 · \d{4}년 \d{1,2}월/);
  await expect(pop.getByText("한도", { exact: true })).toBeVisible();
  await expect(pop.getByText("총사용량")).toBeVisible();
  await expect(pop.getByText("내 사용량")).toBeVisible();
  await expect(pop).toContainText(/총사용량[\d,]+원/);
  await expect(pop).toContainText("내 사용량0원");
  await expect(pop).toContainText(/내 AI 사용 횟수0\/\d+회/);
  await expect(pop).toContainText(/환율 1달러 = [\d,]+원 \(관리자 설정\)/);
  await expect(pop).toContainText("예상 금액이에요. 실제 청구와 조금 다를 수 있어요.");
  await expect(pop.getByRole("link", { name: "자세히 → 관리자 AI" })).toHaveCount(0);
  // Esc closes and gives focus back to the chip
  await page.keyboard.press("Escape");
  await expect(pop).toHaveCount(0);
  await expect(chip(page)).toBeFocused();

  // The editor has its own top bar (no chip); back on a shell page the new figures load.
  const { mapId, nodeId } = await searchExpand(page);
  await page.goto("/");
  await expect(chip(page)).not.toContainText("내 ₩0");
  await expect(chip(page)).toContainText(/내 ₩[1-9][\d,]*/);
  await chip(page).click();
  await expect(popover(page)).toContainText(/내 AI 사용 횟수1\/\d+회/);
  await page.keyboard.press("Escape");

  // The chip listens for `ai-usage-changed`: a call made elsewhere shows without a reload.
  const ok = await page.request.post("/api/ai/expand", { data: { mapId, nodeId, category: "all" } });
  expect(ok.ok()).toBeTruthy();
  await page.evaluate(() => window.dispatchEvent(new Event("ai-usage-changed")));
  await chip(page).click();
  await expect(popover(page)).toContainText(/내 AI 사용 횟수2\/\d+회/);
});

test("admins get the 관리자 AI link in the popover", async ({ page }) => {
  await login(page, E2E_USERS.admin);
  await chip(page).click();
  const link = popover(page).getByRole("link", { name: "자세히 → 관리자 AI" });
  await expect(link).toBeVisible();
  await link.click();
  await expect(page).toHaveURL(/\/admin\/ai$/);
  await expect(page.getByLabel("환율 (1달러당 원)")).toHaveValue(/^\d+$/);
});

test("phone width: the header does not overflow and the chip shows just the percent", async ({ page, browser }, info) => {
  test.skip(info.project.name !== "desktop", "one viewport check is enough");
  const u = await freshUser(browser);
  await login(page, u); // whoami (the login check) is hidden below sm
  await page.setViewportSize({ width: 375, height: 812 });
  await page.reload();
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  // innerText: only the visible (narrow) label, not the display:none wide one
  await expect(chip(page)).toHaveText(/^AI (\d+%|한도 없음)( ?소진)?$/, { useInnerText: true });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await chip(page).click();
  const box = (await popover(page).boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(375);
  const dir = process.env.CREDIT_SHOTS;
  if (dir) await page.screenshot({ path: path.join(dir, "chip-phone-white.png") });
});

test("screenshots: chip and popover in the three themes", async ({ page, browser }, info) => {
  const dir = process.env.CREDIT_SHOTS;
  test.skip(!dir || info.project.name !== "desktop", "set CREDIT_SHOTS=<dir> to capture");
  const u = await freshUser(browser);
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, u);
  for (const theme of ["white", "dark", "mix"] as const) {
    expect((await page.request.patch("/api/account/profile", { data: { theme } })).ok()).toBeTruthy();
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await chip(page).click();
    await expect(popover(page)).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(dir!, `chip-${theme}.png`), clip: { x: 640, y: 0, width: 800, height: 420 } });
  }
  await page.request.patch("/api/account/profile", { data: { theme: "white" } });
});
