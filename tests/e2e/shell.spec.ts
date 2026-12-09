import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { E2E_USERS } from "./seed";

const unique = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** Client controls ignore clicks until React has hydrated the app shell. */
const hydrated = (page: Page) => expect(page.locator("html[data-hydrated]")).toHaveCount(1);

async function login(page: Page, username: string, password: string) {
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel("아이디").fill(username);
  await page.getByLabel("비밀번호").fill(password);
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.getByTestId("whoami")).toBeVisible();
  await hydrated(page);
}

/** A fresh active user so per-user state (theme) never races with other tests. */
async function freshUser(browser: Browser): Promise<{ username: string; password: string }> {
  const username = unique("t");
  const password = "password-1234";
  const ctx = await browser.newContext();
  const req = ctx.request;
  expect((await req.post("/api/account/signup", { data: { username, password, nickname: "테마" } })).status()).toBe(201);
  const signIn = await req.post("/api/auth/sign-in/username", {
    data: { username: E2E_USERS.admin.username, password: E2E_USERS.admin.password },
  });
  expect(signIn.ok()).toBeTruthy();
  const list = await (await req.get(`/api/admin/users?query=${username}`)).json();
  const id = list.users.find((u: { username: string }) => u.username === username).id;
  expect((await req.post(`/api/admin/users/${id}/approve`, { data: {} })).ok()).toBeTruthy();
  await ctx.close();
  return { username, password };
}

test("dashboard: 개인 is a button, the newest team leads the four project cards", async ({ page, browser }) => {
  // a fresh user: alice's parallel tests keep making other projects more recent
  const u = await freshUser(browser);
  await login(page, u.username, u.password);
  const name = unique("팀");
  expect((await page.request.post("/api/projects", { data: { name } })).status()).toBe(201);
  await page.goto("/");
  await expect(page.getByTestId("dash-personal")).toBeVisible();
  const cards = page.getByTestId("project-card");
  await expect(cards.first()).toContainText(name);
  expect(await cards.count()).toBeLessThanOrEqual(4);
  await expect(cards.filter({ hasText: "개인" })).toHaveCount(0);
});

test("theme switch sets data-theme for white, dark and mix and persists after reload", async ({ page, browser }) => {
  const u = await freshUser(browser);
  await login(page, u.username, u.password);
  const html = page.locator("html");
  await expect(html).toHaveAttribute("data-theme", "white");
  for (const [theme, name] of [["dark", "다크"], ["mix", "믹스"], ["white", "화이트"]] as const) {
    const radio = page.getByRole("radio", { name });
    await radio.click();
    await expect(html).toHaveAttribute("data-theme", theme);
    await expect(radio).toBeChecked();
    await expect
      .poll(async () => (await (await page.request.get("/api/account/profile")).json()).profile.theme)
      .toBe(theme);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(page.getByRole("radio", { name })).toBeChecked();
  }
});

/** Relative luminance (0 black .. 1 white) of an element's computed background. */
const bgLuminance = (loc: Locator) =>
  loc.evaluate((el) => {
    const m = getComputedStyle(el).backgroundColor.match(/[\d.]+/g)!.map(Number);
    const [r, g, b] = m.slice(0, 3).map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  });

test("dark canvas is dark; mix keeps a dark canvas with a light sidebar", async ({ page, browser }, info) => {
  test.skip(info.project.name === "tablet-portrait", "sidebar is a drawer on tablet-portrait");
  const u = await freshUser(browser);
  await login(page, u.username, u.password);
  const body = page.locator("body");
  const nav = page.getByRole("navigation", { name: "주 메뉴" });
  const sidebar = nav.locator("xpath=ancestor-or-self::*[contains(@class,'bg-sidebar')][1]");

  expect(await bgLuminance(body)).toBeGreaterThan(0.8); // white
  expect(await bgLuminance(sidebar)).toBeGreaterThan(0.8);

  await page.getByRole("radio", { name: "다크" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(await bgLuminance(body)).toBeLessThan(0.05);
  expect(await bgLuminance(sidebar)).toBeLessThan(0.05);

  await page.getByRole("radio", { name: "믹스" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "mix");
  expect(await bgLuminance(body)).toBeLessThan(0.05);
  expect(await bgLuminance(sidebar)).toBeGreaterThan(0.6); // light sky
});

test("tablet-portrait: sidebar collapses to menu button", async ({ page }, info) => {
  test.skip(info.project.name !== "tablet-portrait", "tablet-portrait only");
  await login(page, E2E_USERS.bob.username, E2E_USERS.bob.password);
  const nav = page.getByRole("navigation", { name: "주 메뉴" });
  await expect(nav).toBeHidden();
  const menu = page.getByRole("button", { name: "메뉴 열기" });
  await expect(menu).toBeVisible();
  const box = await menu.boundingBox();
  expect(box!.width).toBeGreaterThanOrEqual(44);
  expect(box!.height).toBeGreaterThanOrEqual(44);
  await menu.click();
  await expect(nav).toBeVisible();
  await nav.getByRole("link", { name: "프로젝트 모두 보기" }).click();
  await expect(page).toHaveURL(/\/projects$/);
  await expect(nav).toBeHidden();
});

/** On tablet-portrait the sidebar is a drawer: open it first. */
async function openNav(page: Page) {
  const nav = page.getByRole("navigation", { name: "주 메뉴" });
  if (!(await nav.isVisible())) await page.getByRole("button", { name: "메뉴 열기" }).click();
  await expect(nav).toBeVisible();
  return nav;
}

const profileButton = (page: Page) => page.getByRole("button", { name: /프로필 메뉴/ });

test("sidebar shows only 홈 and projects", async ({ page, browser }) => {
  const u = await freshUser(browser);
  await login(page, u.username, u.password);
  const team = unique("팀");
  expect((await page.request.post("/api/projects", { data: { name: team } })).status()).toBe(201);
  await page.goto("/");
  await hydrated(page);
  const nav = await openNav(page);
  await expect(nav.getByRole("link")).toHaveText(["홈", "프로젝트 모두 보기", "개인", team]);
  await nav.getByRole("link", { name: "프로젝트 모두 보기" }).click();
  await expect(page).toHaveURL(/\/projects$/);
});

test("profile menu reaches settings, trash and logout", async ({ page, browser }) => {
  const u = await freshUser(browser);
  await login(page, u.username, u.password);
  const btn = profileButton(page);
  await expect(btn).toHaveAccessibleName(/테마/);
  await expect(btn).toHaveAttribute("aria-haspopup", "menu");
  await expect(btn).toHaveAttribute("aria-expanded", "false");
  const box = await btn.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(44);

  await btn.click();
  await expect(btn).toHaveAttribute("aria-expanded", "true");
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem")).toHaveText(["내 설정", "휴지통", "로그아웃"]);
  // Esc closes and focus returns to the button
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(btn).toBeFocused();
  // outside click closes
  await btn.click();
  await expect(menu).toBeVisible();
  await page.locator("main").click({ position: { x: 5, y: 5 } });
  await expect(menu).toHaveCount(0);

  await btn.click();
  await menu.getByRole("menuitem", { name: "내 설정" }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(menu).toHaveCount(0);
  await btn.click();
  await menu.getByRole("menuitem", { name: "휴지통" }).click();
  await expect(page).toHaveURL(/\/trash$/);
  await btn.click();
  await menu.getByRole("menuitem", { name: "로그아웃" }).click();
  await expect(page).toHaveURL(/\/login$/);
});

test("admins also see 관리자 in the profile menu", async ({ page }) => {
  await login(page, E2E_USERS.admin.username, E2E_USERS.admin.password);
  await profileButton(page).click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem")).toHaveText(["내 설정", "휴지통", "관리자", "로그아웃"]);
  await menu.getByRole("menuitem", { name: "관리자" }).click();
  await expect(page).toHaveURL(/\/admin\/users$/);
});

test("profile menu works by keyboard alone", async ({ page, browser }) => {
  const u = await freshUser(browser);
  await login(page, u.username, u.password);
  const btn = profileButton(page);
  await page.getByRole("searchbox", { name: "맵 검색" }).focus();
  for (let i = 0; i < 15 && !(await btn.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Tab");
  await expect(btn).toBeFocused();

  const menu = page.getByRole("menu");
  const item = (name: string) => menu.getByRole("menuitem", { name });
  await page.keyboard.press("Enter");
  await expect(item("내 설정")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(item("휴지통")).toBeFocused();
  await page.keyboard.press("End");
  await expect(item("로그아웃")).toBeFocused();
  await page.keyboard.press("ArrowDown"); // wraps
  await expect(item("내 설정")).toBeFocused();
  await page.keyboard.press("ArrowUp"); // wraps back
  await expect(item("로그아웃")).toBeFocused();
  await page.keyboard.press("Home");
  await expect(item("내 설정")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/settings$/);
  await expect(menu).toHaveCount(0);
  await expect(btn).toBeFocused(); // not left on <body>

  // ArrowDown on the button opens too; then keyboard logout
  await page.keyboard.press("ArrowDown");
  await expect(item("내 설정")).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/login$/);
});

test("tablet-portrait: an admin's drawer has 관리자, marked current on any /admin page", async ({ page }, info) => {
  test.skip(info.project.name !== "tablet-portrait", "tablet-portrait only");
  await login(page, E2E_USERS.admin.username, E2E_USERS.admin.password);
  await page.goto("/admin/ai");
  await hydrated(page);
  await openNav(page);
  const admin = page.locator("#app-sidebar").getByRole("link", { name: "관리자" });
  await expect(admin).toHaveAttribute("aria-current", "page");
  await page.goto("/settings");
  await hydrated(page);
  await openNav(page);
  await expect(admin).not.toHaveAttribute("aria-current", "page");
  await admin.click();
  await expect(page).toHaveURL(/\/admin\/users$/);
});

test("tablet-portrait: the drawer also has 내 설정, 휴지통 and 로그아웃", async ({ page, browser }, info) => {
  test.skip(info.project.name !== "tablet-portrait", "tablet-portrait only");
  const u = await freshUser(browser);
  await login(page, u.username, u.password);
  await openNav(page);
  const drawer = page.locator("#app-sidebar");
  await expect(drawer.getByRole("link", { name: "내 설정" })).toBeVisible();
  await expect(drawer.getByRole("button", { name: "로그아웃" })).toBeVisible();
  await expect(drawer.getByRole("link", { name: "관리자" })).toHaveCount(0);
  await drawer.getByRole("link", { name: "휴지통" }).click();
  await expect(page).toHaveURL(/\/trash$/);
  await expect(drawer).toBeHidden();
  await openNav(page);
  await drawer.getByRole("button", { name: "로그아웃" }).click();
  await expect(page).toHaveURL(/\/login$/);
});

test("project settings: owner can add co-owner and transfer ownership", async ({ page }) => {
  await login(page, E2E_USERS.alice.username, E2E_USERS.alice.password);
  const name = unique("공유");
  const res = await page.request.post("/api/projects", { data: { name } });
  const { project } = await res.json();
  await page.goto(`/projects/${project.id}/settings`);
  await hydrated(page);
  await expect(page.getByRole("heading", { name })).toBeVisible();

  // Invite bob as a co-owner.
  await page.getByLabel("초대할 사용자 아이디").fill(E2E_USERS.bob.username);
  await page.getByLabel("초대 역할").selectOption("owner");
  await page.getByRole("button", { name: "초대", exact: true }).click();
  const bobRow = page.getByTestId(`member-row-${E2E_USERS.bob.username}`);
  await expect(bobRow).toBeVisible();
  await expect(bobRow.getByLabel("역할")).toHaveValue("owner");

  // Hand ownership over; alice becomes an editor and loses the owner controls.
  await page.getByLabel("새 소유자").selectOption({ label: `${E2E_USERS.bob.nickname} (@${E2E_USERS.bob.username})` });
  await page.getByRole("button", { name: "소유권 넘기기" }).click();
  await page.getByRole("button", { name: "넘기기 확인" }).click();
  const aliceRow = page.getByTestId(`member-row-${E2E_USERS.alice.username}`);
  await expect(aliceRow).toContainText("편집자");
  await expect(page.getByRole("button", { name: "초대", exact: true })).toHaveCount(0);
});
