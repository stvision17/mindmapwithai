import { expect, test, type Page } from "@playwright/test";
import { E2E_USERS } from "./seed";

const uniqueName = () => `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function login(page: Page, username: string, password: string) {
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel("아이디").fill(username);
  await page.getByLabel("비밀번호").fill(password);
  await page.getByRole("button", { name: "로그인" }).click();
}

async function signUpViaApi(page: Page, username: string, password: string) {
  const res = await page.request.post("/api/account/signup", { data: { username, password, nickname: "신청자" } });
  expect(res.status()).toBe(201);
}

test("admin approves a pending user and that user can log in", async ({ page, browser }) => {
  const username = uniqueName();
  await signUpViaApi(page, username, "password-1234");

  await login(page, E2E_USERS.admin.username, E2E_USERS.admin.password);
  await expect(page.getByTestId("whoami")).toBeVisible();
  await page.goto("/admin/users");
  const row = page.getByTestId(`user-row-${username}`);
  await row.getByRole("button", { name: "승인" }).click();
  await expect(row.getByText("활성")).toBeVisible();

  const ctx = await browser.newContext();
  const p2 = await ctx.newPage();
  await login(p2, username, "password-1234");
  await expect(p2.getByTestId("whoami")).toContainText(username);
  await ctx.close();
});

test("admin resets password and user is forced to change it on login", async ({ page, browser }) => {
  const username = uniqueName();
  await signUpViaApi(page, username, "password-1234");
  await login(page, E2E_USERS.admin.username, E2E_USERS.admin.password);
  await expect(page.getByTestId("whoami")).toBeVisible();
  await page.goto("/admin/users");
  const row = page.getByTestId(`user-row-${username}`);
  await row.getByRole("button", { name: "승인" }).click();
  await row.getByRole("button", { name: "비밀번호 초기화" }).click();
  const notice = page.getByTestId("admin-notice");
  await expect(notice).toContainText("임시 비밀번호: ");
  const temp = (await notice.innerText()).replace("임시 비밀번호: ", "").trim();
  expect(temp).toHaveLength(12);

  const ctx = await browser.newContext();
  const p2 = await ctx.newPage();
  await login(p2, username, temp);
  await expect(p2).toHaveURL(/\/change-password$/);
  await expect(p2.locator("html[data-hydrated]")).toHaveCount(1);
  await p2.getByLabel("현재 비밀번호").fill(temp);
  await p2.getByLabel(/^새 비밀번호 \(/).fill("brand-new-pass-1");
  await p2.getByLabel("새 비밀번호 확인").fill("brand-new-pass-1");
  await p2.getByRole("button", { name: "변경" }).click();
  await expect(p2.getByTestId("whoami")).toContainText(username);
  await ctx.close();
});

test("non-admin is kept out of admin pages and api", async ({ page }) => {
  await login(page, E2E_USERS.alice.username, E2E_USERS.alice.password);
  await expect(page.getByTestId("whoami")).toBeVisible();
  expect((await page.request.get("/api/admin/users")).status()).toBe(403);
  await page.goto("/admin/users");
  await expect(page).toHaveURL(/\/$/);
});

test("admin sees the projects list", async ({ page }) => {
  await login(page, E2E_USERS.admin.username, E2E_USERS.admin.password);
  await expect(page.getByTestId("whoami")).toBeVisible();
  await page.goto("/admin/projects");
  await expect(page.getByRole("heading", { name: "프로젝트" })).toBeVisible();
});

test("admin edits the 회의 settings (meetings on in e2e); out-of-range values are refused", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "one project only: the settings are shared by every e2e worker");
  await login(page, E2E_USERS.admin.username, E2E_USERS.admin.password);
  await expect(page.getByTestId("whoami")).toBeVisible();
  await page.goto("/admin/settings");
  const section = page.getByTestId("meeting-settings");
  await expect(section.getByRole("heading", { name: "회의" })).toBeVisible();
  const monthly = section.locator('input[name="monthlyMinutesPerUser"]');
  await expect(monthly).toHaveValue("600");
  // 0 = no monthly limit (harmless for the other specs, which never reach 600 minutes)
  await monthly.fill("0");
  await section.getByRole("button", { name: "회의 설정 저장" }).click();
  await expect(page.getByTestId("meeting-settings-status")).toHaveText("저장했습니다");
  await page.reload();
  await expect(page.getByTestId("meeting-settings").locator('input[name="monthlyMinutesPerUser"]')).toHaveValue("0");
  const bad = await page.request.put("/api/admin/settings", { data: { meeting: { maxConcurrent: 7 } } });
  expect(bad.status()).toBe(400);
});
