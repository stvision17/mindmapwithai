import { expect, test, type Browser, type Page } from "@playwright/test";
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

test("dashboard shows project cards with 개인 first", async ({ page }) => {
  await login(page, E2E_USERS.alice.username, E2E_USERS.alice.password);
  const name = unique("팀");
  expect((await page.request.post("/api/projects", { data: { name } })).status()).toBe(201);
  await page.goto("/");
  const cards = page.getByTestId("project-card");
  await expect(cards.first()).toContainText("개인");
  await expect(cards.filter({ hasText: name })).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "다가오는 일정" })).toBeVisible();
});

test("theme switch to kids sets data-theme=kids and persists after reload", async ({ page, browser }) => {
  const u = await freshUser(browser);
  await login(page, u.username, u.password);
  const html = page.locator("html");
  const kids = page.getByRole("radio", { name: "키즈" });
  await expect(html).toHaveAttribute("data-theme", "default");
  await kids.click();
  await expect(html).toHaveAttribute("data-theme", "kids");
  await expect(kids).toBeChecked();
  await expect
    .poll(async () => (await (await page.request.get("/api/account/profile")).json()).profile.theme)
    .toBe("kids");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "kids");
  await expect(page.getByRole("radio", { name: "키즈" })).toBeChecked();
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
  await nav.getByRole("link", { name: "프로젝트", exact: true }).click();
  await expect(page).toHaveURL(/\/projects$/);
  await expect(nav).toBeHidden();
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
