import { expect, test, type Browser, type Page } from "@playwright/test";
import path from "node:path";
import { E2E_USERS } from "./seed";

// The top-bar AI credit chip. The e2e server runs with AI_FAKE=1; the DB is shared by parallel
// workers, so each test uses a fresh user and never asserts the shared 총; tones use a mocked response.
// CREDIT_SHOTS=<dir> also saves chip + popover screenshots in the three themes there.

const unique = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

async function freshUser(browser: Browser, nickname = "김민지") {
  const u = { username: unique("crd"), password: "credit-pass-1" };
  const ctx = await browser.newContext();
  await ctx.request.post("/api/account/signup", { data: { ...u, nickname } });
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


test("the credit route needs a session (through the proxy)", async ({ playwright, baseURL }) => {
  const anon = await playwright.request.newContext({ baseURL });
  expect((await anon.get("/api/ai/credit")).status()).toBe(401);
  await anon.dispose();
});

const noOverflow = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

test("narrow widths: no header overflow, the search box keeps some room, the popover stays on screen", async ({ page, browser }, info) => {
  test.skip(info.project.name !== "desktop", "one viewport check is enough");
  test.setTimeout(60_000);
  const u = await freshUser(browser, "아주긴닉네임을가진사용자");
  await login(page, u); // whoami (the login check) is hidden below sm
  for (const width of [375, 640, 700, 768]) {
    await page.setViewportSize({ width, height: 812 });
    await page.reload();
    await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
    // below md only the percent label shows (innerText skips the display:none wide label)
    if (width < 768) await expect(chip(page)).toHaveText(/^AI( \d+%| 소진)?$/, { useInnerText: true });
    else await expect(chip(page)).toContainText(/내 ₩/, { useInnerText: true });
    await noOverflow(page);
    const search = (await page.getByRole("searchbox", { name: "맵 검색" }).boundingBox())!;
    expect(search.width, `search width at ${width}px`).toBeGreaterThanOrEqual(44);
    await chip(page).click();
    const box = (await popover(page).boundingBox())!;
    expect(box.x, `popover left at ${width}px`).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, `popover right at ${width}px`).toBeLessThanOrEqual(width);
    const dir = process.env.CREDIT_SHOTS;
    if (dir) await page.screenshot({ path: path.join(dir, `chip-w${width}-white.png`) });
    await page.keyboard.press("Escape");
  }
});

/** Shows the chip with mocked figures (no shared settings are touched). */
async function mockCredit(page: Page, o: { totalUsd: number; budgetUsd?: number; exhausted?: boolean }) {
  const budgetUsd = o.budgetUsd ?? 100;
  await page.route("**/api/ai/credit", (route) =>
    route.fulfill({
      json: {
        month: "2026-12", rate: 1400, budgetUsd, totalUsd: o.totalUsd, mineUsd: 1.5,
        budgetKrw: budgetUsd * 1400, totalKrw: Math.round(o.totalUsd * 1400), mineKrw: 2100,
        exhausted: !!o.exhausted, used: 12, limit: 300,
      },
    }),
  );
}

test("tones: 80% warning and 소진 danger render from the figures", async ({ page, browser }, info) => {
  test.skip(info.project.name !== "desktop", "one check is enough");
  test.setTimeout(90_000);
  const u = await freshUser(browser);
  await login(page, u);
  const dir = process.env.CREDIT_SHOTS;
  const cases = [
    { name: "warning", mock: { totalUsd: 85 }, tone: "warning", label: /AI ₩119,000 \/ ₩140,000/ },
    { name: "spent", mock: { totalUsd: 104 }, tone: "danger", label: /소진/ },
    { name: "exhausted", mock: { totalUsd: 30, exhausted: true }, tone: "danger", label: /소진/ },
    { name: "nobudget", mock: { totalUsd: 3, budgetUsd: 0 }, tone: "normal", label: /한도 없음/ },
  ] as const;
  for (const theme of ["white", "dark", "mix"] as const) {
    expect((await page.request.patch("/api/account/profile", { data: { theme } })).ok()).toBeTruthy();
    for (const c of cases) {
      await page.unroute("**/api/ai/credit");
      await mockCredit(page, c.mock);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto("/");
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await expect(chip(page)).toHaveAttribute("data-tone", c.tone);
      await expect(chip(page)).toContainText(c.label);
      await chip(page).click();
      await expect(popover(page)).toBeVisible();
      await expect(popover(page)).not.toContainText(/NaN|Infinity/);
      if (c.name === "exhausted") await expect(popover(page)).toContainText("AI 크레딧이 소진되었어요");
      if (c.name === "nobudget") await expect(popover(page).getByRole("progressbar")).toHaveCount(0);
      if (dir && (c.name === "warning" || c.name === "exhausted")) {
        await page.waitForTimeout(200);
        await page.screenshot({ path: path.join(dir, `chip-${c.name}-${theme}.png`), clip: { x: 640, y: 0, width: 800, height: 420 } });
      }
    }
  }
  // phones: spent / no budget use a short label (no percent, no badge) and the search box keeps its room
  for (const [name, mock, text] of [
    ["spent", { totalUsd: 104 }, /^AI 소진$/],
    ["nobudget", { totalUsd: 3, budgetUsd: 0 }, /^AI$/],
  ] as const) {
    await page.unroute("**/api/ai/credit");
    await mockCredit(page, mock);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/");
    await expect(chip(page)).toHaveText(text, { useInnerText: true });
    await expect(chip(page)).toHaveAttribute("aria-label", /^AI 크레딧 사용량/);
    await noOverflow(page);
    const search = (await page.getByRole("searchbox", { name: "맵 검색" }).boundingBox())!;
    expect(search.width, `search width, ${name}`).toBeGreaterThanOrEqual(44);
    if (dir && name === "spent") await page.screenshot({ path: path.join(dir, "chip-phone-spent-mix.png"), clip: { x: 0, y: 0, width: 375, height: 120 } });
  }
  await page.request.patch("/api/account/profile", { data: { theme: "white" } });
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

test("the map editor's top bar has the chip, and it refreshes after an AI action with no reload", async ({ page, browser }) => {
  test.setTimeout(90_000);
  const u = await freshUser(browser);
  await login(page, u);
  const { mapId } = await searchExpand(page);
  // the expand above already ran in this page (the chip was mounted before it): 내 moved off 0원 without a reload
  await expect(chip(page)).toHaveAttribute("aria-label", /내 [1-9][\d,]*원/);
  const mine = async () => Number((await chip(page).getAttribute("aria-label"))!.match(/내 ([\d,]+)원/)![1].replace(/,/g, ""));
  const before = await mine();
  // and once more, watching 내 grow in place
  const dialog = page.getByRole("dialog", { name: "AI 가지 늘리기" });
  await dialog.getByRole("button", { name: "취소" }).click();
  await expect(dialog).toHaveCount(0);
  const target = page.getByTestId("mind-node").filter({ hasText: "AI 뉴스 검색" });
  await target.click();
  await page.getByRole("button", { name: "AI 가지 늘리기" }).click();
  await dialog.getByRole("button", { name: "실행" }).click({ timeout: 10_000 });
  await expect(dialog.getByTestId("expand-idea")).toHaveCount(5);
  await expect.poll(mine).toBeGreaterThan(before);
  await dialog.getByRole("button", { name: "취소" }).click();
  await expect(dialog).toHaveCount(0);
  await chip(page).click();
  await expect(popover(page)).toContainText(/내 AI 사용 횟수2\/\d+회/);
  expect(page.url()).toContain(`/maps/${mapId}`);
});

test("editor at phone width: the chip fits; popover focus-out closes it", async ({ page, browser }, info) => {
  test.skip(info.project.name !== "desktop", "one viewport check is enough");
  const u = await freshUser(browser);
  await login(page, u);
  const res = await page.request.post("/api/maps", { data: { title: unique("폰맵"), templateKey: "blank" } });
  const mapId = (await res.json()).map.id as string;
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`/maps/${mapId}`);
  await expect(page.getByTestId("collab-status")).toHaveAttribute("data-status", "connected", { timeout: 15_000 });
  await expect(chip(page)).toHaveText(/^AI( \d+%| 소진)?$/, { useInnerText: true });
  const box = (await chip(page).boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(375);
  await noOverflow(page);
  const title = (await page.getByRole("heading", { level: 1 }).boundingBox())!;
  info.annotations.push({ type: "editor title width at 375", description: String(Math.round(title.width)) });
  const redo = (await page.getByRole("button", { name: "다시 실행" }).boundingBox())!;
  info.annotations.push({ type: "editor redo button right edge at 375", description: String(Math.round(redo.x + redo.width)) });
  console.log(`EDITOR375 title=${Math.round(title.width)} redoRight=${Math.round(redo.x + redo.width)}`);
  const dir = process.env.CREDIT_SHOTS;
  if (dir) await page.screenshot({ path: path.join(dir, "editor-phone-white.png"), clip: { x: 0, y: 0, width: 375, height: 200 } });
  // Tab out of the open popover (no links in it for a normal user) closes it
  await chip(page).click();
  await expect(popover(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(popover(page)).toHaveCount(0);
});

test("screenshot: the chip in the editor top bar (white)", async ({ page, browser }, info) => {
  const dir = process.env.CREDIT_SHOTS;
  test.skip(!dir || info.project.name !== "desktop", "set CREDIT_SHOTS=<dir> to capture");
  const u = await freshUser(browser);
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, u);
  const res = await page.request.post("/api/maps", { data: { title: "캠페인 아이디어", templateKey: "brainstorm" } });
  await page.goto(`/maps/${(await res.json()).map.id}`);
  await expect(page.getByTestId("collab-status")).toHaveAttribute("data-status", "connected", { timeout: 15_000 });
  await chip(page).click();
  await expect(popover(page)).toBeVisible();
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(dir!, "editor-white.png"), clip: { x: 0, y: 0, width: 1440, height: 440 } });
});
