import { expect, test, type Page } from "@playwright/test";
import { E2E_USERS } from "./seed";

type Cred = { username: string; password: string };

async function login(page: Page, u: Cred) {
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel("아이디").fill(u.username);
  await page.getByLabel("비밀번호").fill(u.password);
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.getByTestId("whoami")).toBeVisible();
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
}

// The e2e server has no SMTP settings: mail stays off (the production default until the account is chosen).
// The on state (prefs, test mail) is covered by tests/services/mail-routes.test.ts with a stub transport.
test("mail off: settings section explains it, admin shows 「메일 꺼짐」, API says disabled", async ({ page }) => {
  await login(page, E2E_USERS.admin);
  await page.goto("/settings");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "메일 알림" })).toBeVisible();
  await expect(page.getByTestId("mail-off")).toHaveText("메일 기능이 아직 꺼져 있어요 (관리자가 메일 서버를 설정하면 켜져요)");
  await expect(page.getByTestId("mail-section")).toHaveCount(0);
  // the other settings sections still render
  await expect(page.getByTestId("calendar-feed")).toBeVisible();

  const prefs = await page.request.get("/api/account/mail-prefs");
  expect(prefs.status()).toBe(200);
  expect((await prefs.json()).enabled).toBe(false);
  const t = await page.request.post("/api/account/test-mail");
  expect(t.status()).toBe(409);
  expect((await t.json()).message).toBe("보내지 못했어요: 메일 기능이 꺼져 있어요");

  await page.goto("/admin/users");
  await expect(page.getByTestId("admin-mail-status")).toHaveText("메일 꺼짐");
});
