import { expect, test, type Page } from "@playwright/test";
import path from "node:path";
import { E2E_USERS } from "./seed";

// Design-review screenshots, not a regression test: SCREENS=1 npx playwright test screens-schedule --project=desktop --workers=1
test.skip(!process.env.SCREENS, "set SCREENS=1 to capture design screenshots");

const OUT = path.resolve(process.cwd(), ".superpowers/sdd/plan/screens");
const shot = (page: Page, name: string) => page.screenshot({ path: path.join(OUT, `task14-${name}.png`), fullPage: false });
const day = (n: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(new Date(Date.now() + n * 86_400_000));

async function settle(page: Page) {
  await page.waitForLoadState("load");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(500);
}

test("capture schedule screenshots", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel("아이디").fill(E2E_USERS.alice.username);
  await page.getByLabel("비밀번호").fill(E2E_USERS.alice.password);
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.getByTestId("whoami")).toBeVisible();

  const req = page.request;
  const projectId = (await (await req.post("/api/projects", { data: { name: "마케팅 2분기 기획" } })).json()).project.id as string;
  const mapId = (await (await req.post("/api/maps", { data: { projectId, title: "캠페인 아이디어", templateKey: "brainstorm" } })).json()).map.id as string;
  await req.post("/api/maps", { data: { projectId, title: "6월 콘텐츠 일정", templateKey: "schedule" } });
  const items: Record<string, unknown>[] = [
    { title: "캠페인 기획안 제출", startDate: day(-1), endDate: day(2), assignee: "민수", status: "in_progress", mapId, memo: "팀장 검토 전까지" },
    { title: "디자인 시안 공유", startDate: day(3), endDate: day(3), assignee: "지현", memo: "" },
    { title: "예산 확정 회의", startDate: day(5), endDate: day(6), assignee: "서연" },
    { title: "랜딩 페이지 오픈", startDate: day(9), endDate: day(12), assignee: "도윤", status: "planned" },
    { title: "지난 분기 보고서", startDate: day(-6), endDate: day(-4), assignee: "민수", status: "done" },
    { title: "SNS 콘텐츠 제작", startDate: day(1), endDate: day(1), assignee: "하준" },
  ];
  for (const it of items) await req.post("/api/schedule", { data: { projectId, ...it } });

  await page.goto(`/schedule?project=${projectId}`);
  await settle(page);
  await shot(page, "table-desktop");
  await page.goto(`/schedule?project=${projectId}&view=calendar`);
  await settle(page);
  await shot(page, "calendar-desktop");
  await page.goto("/");
  await settle(page);
  await shot(page, "dashboard-desktop");

  await page.setViewportSize({ width: 800, height: 1280 });
  await page.goto(`/schedule?project=${projectId}&view=calendar`);
  await settle(page);
  await shot(page, "calendar-tablet-portrait");
  await page.goto(`/schedule?project=${projectId}`);
  await settle(page);
  await shot(page, "table-tablet-portrait");
});
