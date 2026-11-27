import { expect, test, type Page } from "@playwright/test";
import path from "node:path";
import { E2E_USERS } from "./seed";

// Design-review screenshots, not a regression test: SCREENS=1 npx playwright test screens-maps --project=desktop --workers=1
test.skip(!process.env.SCREENS, "set SCREENS=1 to capture design screenshots");

const OUT = path.resolve(process.cwd(), ".superpowers/sdd/plan/screens");
const shot = (page: Page, name: string) => page.screenshot({ path: path.join(OUT, `task13-${name}.png`), fullPage: false });

async function settle(page: Page) {
  await page.waitForLoadState("load");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(500);
}

test("capture map list screenshots", async ({ page }) => {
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
  const titles: [string, string][] = [
    ["캠페인 아이디어 브레인스토밍", "brainstorm"],
    ["6월 콘텐츠 일정", "schedule"],
    ["신규 기능 정리", "features"],
    ["발표 자료 목차", "docOutline"],
    ["빈 맵 메모", "blank"],
  ];
  const ids: string[] = [];
  for (const [title, templateKey] of titles) {
    const r = await req.post("/api/maps", { data: { projectId, title, templateKey } });
    ids.push((await r.json()).map.id);
  }
  await req.patch(`/api/maps/${ids[0]}`, { data: { tags: ["캠페인", "아이디어"] } });
  await req.put(`/api/maps/${ids[1]}/favorite`, { data: { on: true } });
  await req.patch(`/api/maps/${ids[2]}`, { data: { title: "신규 기능 정리 (수정)" } });

  const base = `/projects/${projectId}`;
  await page.goto(base);
  await settle(page);
  await shot(page, "cards-desktop");
  await page.goto(`${base}?view=list`);
  await settle(page);
  await shot(page, "list-desktop");
  await page.goto(`${base}?view=calendar`);
  await settle(page);
  await shot(page, "calendar-desktop");

  await page.setViewportSize({ width: 800, height: 1280 });
  await page.goto(`${base}?view=calendar`);
  await settle(page);
  await shot(page, "calendar-tablet-portrait");
});
