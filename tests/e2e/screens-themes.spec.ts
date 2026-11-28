import { expect, test, type Page } from "@playwright/test";
import path from "node:path";
import { E2E_USERS } from "./seed";

// Design-review screenshots of the three themes:
//   SCREENS=1 npx playwright test screens-themes --project=desktop
test.skip(!process.env.SCREENS, "set SCREENS=1 to capture design screenshots");

const OUT = path.resolve(process.cwd(), "test-results/themes");
const unique = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

async function login(page: Page, u: { username: string; password: string }) {
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel("아이디").fill(u.username);
  await page.getByLabel("비밀번호").fill(u.password);
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.getByTestId("whoami")).toBeVisible();
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
}

test("capture the three themes", async ({ page, browser }, info) => {
  test.skip(info.project.name !== "desktop", "one capture is enough");
  test.setTimeout(240_000);
  const u = { username: unique("thm"), password: "screens-pass-1" };
  const ctx = await browser.newContext();
  await ctx.request.post("/api/account/signup", { data: { ...u, nickname: "김민지" } });
  await ctx.request.post("/api/auth/sign-in/username", { data: { username: E2E_USERS.admin.username, password: E2E_USERS.admin.password } });
  const list = await (await ctx.request.get(`/api/admin/users?query=${u.username}`)).json();
  const id = list.users.find((x: { username: string }) => x.username === u.username).id;
  await ctx.request.post(`/api/admin/users/${id}/approve`, { data: {} });
  await ctx.close();

  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, u);
  const req = page.request;
  const projectId = (await (await req.post("/api/projects", { data: { name: "신제품 기획" } })).json()).project.id;
  await req.post("/api/projects", { data: { name: "마케팅 2분기" } });
  const mapId = (await (await req.post("/api/maps", { data: { projectId, title: "캠페인 아이디어", templateKey: "brainstorm" } })).json()).map.id;
  await req.post("/api/maps", { data: { projectId, title: "회의 정리", templateKey: "features" } });

  for (const theme of ["white", "dark", "mix"] as const) {
    expect((await req.patch("/api/account/profile", { data: { theme } })).ok()).toBeTruthy();
    for (const [name, url] of [["maplist", `/projects/${projectId}`], ["editor", `/maps/${mapId}`]] as const) {
      await page.goto(url);
      await page.evaluate(() => document.fonts.ready);
      if (name === "editor") await expect(page.getByTestId("collab-status")).toHaveAttribute("data-status", "connected", { timeout: 15_000 });
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await page.mouse.move(5, 300);
      await page.waitForTimeout(800);
      await page.screenshot({ path: path.join(OUT, `${name}-${theme}.png`) });
    }
  }
  await req.patch("/api/account/profile", { data: { theme: "white" } });
});
