import { expect, test, type Page } from "@playwright/test";
import path from "node:path";
import { E2E_USERS } from "./seed";

// Design-review screenshots, not a regression test: SCREENS=1 npx playwright test screens --project=desktop --workers=1
test.skip(!process.env.SCREENS, "set SCREENS=1 to capture design screenshots");

const OUT = path.resolve(process.cwd(), ".superpowers/sdd/plan/screens");
const shot = (page: Page, name: string) => page.screenshot({ path: path.join(OUT, `task10-${name}.png`), fullPage: false });

async function login(page: Page, u: { username: string; password: string }) {
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel("아이디").fill(u.username);
  await page.getByLabel("비밀번호").fill(u.password);
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.getByTestId("whoami")).toBeVisible();
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
}

async function settle(page: Page) {
  await page.waitForLoadState("load");
  if (!page.url().includes("/login")) await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(600);
}

async function setTheme(page: Page, theme: "default" | "kids") {
  expect((await page.request.patch("/api/account/profile", { data: { theme } })).ok()).toBeTruthy();
}

test("capture design screenshots", async ({ page, browser }) => {
  test.setTimeout(300_000);
  // Login page (logged out).
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await settle(page);
  await shot(page, "login-desktop");

  // Seed a believable workspace for alice (a "screens" marker keeps reruns idempotent-ish).
  const u = { username: "scr_minji", password: "screens-pass-1" };
  const admin = await browser.newContext();
  const ar = admin.request;
  const signup = await ar.post("/api/account/signup", { data: { ...u, nickname: "김민지" } });
  if (signup.status() === 201) {
    await ar.post("/api/auth/sign-in/username", { data: { username: E2E_USERS.admin.username, password: E2E_USERS.admin.password } });
    const list = await (await ar.get(`/api/admin/users?query=${u.username}`)).json();
    const id = list.users.find((x: { username: string }) => x.username === u.username).id;
    await ar.post(`/api/admin/users/${id}/approve`, { data: {} });
  }
  await admin.close();

  await login(page, u);
  const req = page.request;
  const existing = (await (await req.get("/api/projects")).json()).projects as { id: string; name: string; isPersonal: boolean }[];
  if (existing.length === 1) {
    const personal = existing[0].id;
    const mk = async (name: string) => (await (await req.post("/api/projects", { data: { name } })).json()).project.id as string;
    const team = await mk("마케팅 2분기 기획");
    const family = await mk("우리 가족 여름 여행");
    const lab = await mk("신제품 아이디어 모음");
    const maps: [string, string, string, string[]][] = [
      [personal, "읽고 싶은 책", "blank", ["독서"]],
      [team, "캠페인 메시지 정리", "brainstorm", ["캠페인", "카피"]],
      [team, "5월 행사 일정", "schedule", ["행사"]],
      [family, "제주도 3박 4일", "schedule", ["여행"]],
      [family, "준비물 체크", "blank", []],
      [lab, "스마트 화분 기능", "features", ["IoT"]],
      [team, "경쟁사 분석 개요", "docOutline", ["리서치"]],
    ];
    for (const [projectId, title, templateKey, tags] of maps) {
      const m = (await (await req.post("/api/maps", { data: { projectId, title, templateKey } })).json()).map;
      if (tags.length) await req.patch(`/api/maps/${m.id}`, { data: { tags } });
      if (title === "제주도 3박 4일" || title === "캠페인 메시지 정리") await req.put(`/api/maps/${m.id}/favorite`, { data: { on: true } });
    }
    await req.post("/api/invites/project", { data: { projectId: team, username: E2E_USERS.alice.username, role: "editor" } });
    await req.post("/api/invites/project", { data: { projectId: team, username: E2E_USERS.bob.username, role: "viewer" } });
    await req.post("/api/invites/project", { data: { projectId: team, username: E2E_USERS.admin.username, role: "owner" } });
  }
  const projects = (await (await req.get("/api/projects")).json()).projects as { id: string; name: string }[];
  const team = projects.find((p) => p.name === "마케팅 2분기 기획")!.id;

  await setTheme(page, "default");
  await page.goto("/");
  await settle(page);
  await shot(page, "dashboard-default-desktop");

  await page.goto(`/projects/${team}/settings`);
  await settle(page);
  await shot(page, "project-settings-desktop");

  await page.goto("/settings");
  await settle(page);
  await shot(page, "my-settings-desktop");

  await setTheme(page, "kids");
  await page.goto("/");
  await settle(page);
  await shot(page, "dashboard-kids-desktop");

  // Tablet landscape (10" tablet held sideways).
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await settle(page);
  await shot(page, "dashboard-kids-tablet-landscape");
  await setTheme(page, "default");
  await page.goto("/");
  await settle(page);
  await shot(page, "dashboard-default-tablet-landscape");

  // Touch-target audit at tablet-portrait width: report visible controls under 44px tall.
  await page.setViewportSize({ width: 800, height: 1280 });
  for (const url of ["/", `/projects/${team}/settings`, "/settings", "/projects"]) {
    await page.goto(url);
    await settle(page);
    const small = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("a, button, select, input, [role=radio]")]
        .filter((el) => el.offsetParent !== null && el.closest("[aria-hidden=true]") === null)
        .map((el) => ({ el, r: el.getBoundingClientRect() }))
        .filter(({ r }) => r.width > 0 && r.height < 44)
        .map(({ el, r }) => `${el.tagName}:${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 20)}:${Math.round(r.height)}`),
    );
    console.log(`TOUCH ${url} ->`, small.length ? small.join(" | ") : "ok");
  }

  await page.setViewportSize({ width: 800, height: 1280 });
  await page.goto("/");
  await settle(page);
  await shot(page, "dashboard-default-tablet-portrait");
  await page.getByRole("button", { name: "메뉴 열기" }).click();
  await page.waitForTimeout(500);
  await shot(page, "dashboard-default-tablet-portrait-menu");

  await page.setViewportSize({ width: 800, height: 1280 });
  await setTheme(page, "kids");
  await page.goto("/");
  await settle(page);
  await shot(page, "dashboard-kids-tablet-portrait");
  await setTheme(page, "default");
});
