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

test("calendar feed: create, fetch, replace and disconnect", async ({ page, playwright }, info) => {
  test.skip(info.project.name !== "desktop", "one project only: a user has a single feed shared by every e2e worker");
  page.on("dialog", (d) => void d.accept());
  await login(page, E2E_USERS.alice);

  const p = await page.request.post("/api/projects", { data: { name: unique("달력팀") } });
  expect(p.status()).toBe(201);
  const projectId = (await p.json()).project.id as string;
  const title = unique("구독일정");
  const memo = unique("비밀메모");
  const item = await page.request.post("/api/schedule", {
    data: { projectId, title, startDate: todayKst(), endDate: todayKst(), memo },
  });
  expect(item.status()).toBe(201);

  await page.goto("/settings");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  const section = page.getByTestId("calendar-feed");
  await expect(section.getByText("구글·애플 달력에 이 주소를 넣으면 내 프로젝트 일정이 보여요. 주소는 지금 한 번만 보여요.")).toBeVisible();
  // a previous run may have left a feed: either button creates a fresh one
  await section.getByRole("button", { name: /구독 주소 만들기|새 주소 만들기/ }).click();
  const urlBox = section.getByTestId("calendar-feed-url");
  await expect(urlBox).toBeVisible();
  const url1 = (await urlBox.textContent())!.trim();
  expect(url1).toMatch(/\/api\/calendar\/smm_cal_[A-Za-z0-9_-]{43}\.ics$/);
  await expect(section.getByTestId("calendar-feed-status")).toContainText(`만든 날 ${todayKst()}`);

  // a calendar app has no session cookie
  const anon = await playwright.request.newContext();
  const r1 = await anon.get(url1);
  expect(r1.status()).toBe(200);
  expect(r1.headers()["content-type"]).toBe("text/calendar; charset=utf-8");
  const body = await r1.text();
  expect(body).toContain("BEGIN:VCALENDAR");
  expect(body.replace(/\r\n /g, "")).toContain(title);
  expect(body).not.toContain(memo);

  await section.getByRole("button", { name: "새 주소 만들기 (예전 주소는 끊겨요)" }).click();
  await expect(urlBox).not.toHaveText(url1);
  const url2 = (await urlBox.textContent())!.trim();
  expect((await anon.get(url1)).status()).toBe(404);
  expect((await anon.get(url2)).status()).toBe(200);

  await section.getByRole("button", { name: "끊기" }).click();
  await expect(section.getByRole("button", { name: "구독 주소 만들기" })).toBeVisible();
  expect((await anon.get(url2)).status()).toBe(404);
  await anon.dispose();
});
