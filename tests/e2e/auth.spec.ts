import { expect, test } from "@playwright/test";
import { E2E_USERS } from "./seed";

const uniqueName = () => `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

test("signup shows waiting-for-approval message", async ({ page }) => {
  const username = uniqueName();
  await page.goto("/signup");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel(/아이디/).fill(username);
  await page.getByLabel("닉네임").fill("신규");
  await page.getByLabel(/^비밀번호/).fill("password-1234");
  await page.getByRole("button", { name: "가입 신청" }).click();
  await expect(page.getByText("관리자 승인 후 로그인할 수 있습니다")).toBeVisible();

  // The pending account cannot log in yet.
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel("아이디").fill(username);
  await page.getByLabel("비밀번호").fill("password-1234");
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.locator("p[role=alert]")).toHaveText("관리자 승인 대기 중인 계정입니다");
});

test("unauthenticated visit redirects to /login", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
});

test("seeded user can log in and out", async ({ page }) => {
  const u = E2E_USERS.alice;
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel("아이디").fill(u.username);
  await page.getByLabel("비밀번호").fill(u.password);
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.getByTestId("whoami")).toContainText(u.username);
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByRole("button", { name: /프로필 메뉴/ }).click();
  await page.getByRole("menuitem", { name: "로그아웃" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
});

test("wrong password shows an error", async ({ page }) => {
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel("아이디").fill(E2E_USERS.bob.username);
  await page.getByLabel("비밀번호").fill("not-the-password");
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.locator("p[role=alert]")).toContainText("올바르지 않습니다");
});

test("proxy matcher does not skip extension-lookalike paths", async ({ page }) => {
  for (const p of ["/xpng", "/maps/logo-ico", "/foo/agif"]) {
    await page.goto(p);
    await expect(page).toHaveURL(/\/login$/);
  }
});
