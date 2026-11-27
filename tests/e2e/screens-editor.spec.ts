import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import path from "node:path";
import { E2E_USERS } from "./seed";

// Design-review screenshots, not a regression test:
//   SCREENS=1 npx playwright test screens-editor --project=desktop --workers=1
test.skip(!process.env.SCREENS, "set SCREENS=1 to capture design screenshots");
test.use({ actionTimeout: 10_000 });

const OUT = path.resolve(process.cwd(), ".superpowers/sdd/plan/screens");
const shot = (page: Page, name: string) => page.screenshot({ path: path.join(OUT, `task11-${name}.png`) });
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

async function newUser(browser: Browser, nickname: string) {
  const u = { username: unique("scr"), password: "screens-pass-1" };
  const ctx = await browser.newContext();
  const r = ctx.request;
  await r.post("/api/account/signup", { data: { ...u, nickname } });
  await r.post("/api/auth/sign-in/username", { data: { username: E2E_USERS.admin.username, password: E2E_USERS.admin.password } });
  const list = await (await r.get(`/api/admin/users?query=${u.username}`)).json();
  const id = list.users.find((x: { username: string }) => x.username === u.username).id;
  await r.post(`/api/admin/users/${id}/approve`, { data: {} });
  await ctx.close();
  return u;
}

async function openMap(page: Page, mapId: string) {
  await page.goto(`/maps/${mapId}`);
  await expect(page.getByTestId("collab-status")).toHaveAttribute("data-status", "connected", { timeout: 15_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(700);
}

const node = (page: Page, text: string) => page.getByTestId("mind-node").filter({ hasText: text }).first();

async function settle(page: Page) {
  await page.mouse.move(5, 300);
  await page.waitForTimeout(500);
}

test("capture editor screenshots", async ({ browser }, info) => {
  test.skip(info.project.name !== "desktop", "one capture is enough");
  test.setTimeout(300_000);
  const owner = await newUser(browser, "김민지");
  const ctxOpts = { viewport: { width: 1440, height: 900 } };
  const ownerCtx: BrowserContext = await browser.newContext(ctxOpts);
  const page = await ownerCtx.newPage();
  await login(page, owner);
  const req = page.request;
  const projectId = (await (await req.post("/api/projects", { data: { name: "신제품 기획" } })).json()).project.id;
  const mapId = (await (await req.post("/api/maps", { data: { projectId, title: "캠페인 아이디어", templateKey: "brainstorm" } })).json()).map.id;
  await req.post("/api/invites/map", { data: { mapId, username: E2E_USERS.bob.username, role: "editor" } });

  // Decorate a few nodes through the toolbar.
  await openMap(page, mapId);
  const decorate = async (text: string, steps: (p: Page) => Promise<void>) => {
    await node(page, text).click();
    await steps(page);
  };
  const toolbar = () => page.getByRole("toolbar", { name: "노드 꾸미기" });
  await decorate("아이디어 1", async (p) => {
    await toolbar().getByRole("button", { name: "이모지" }).click();
    await p.getByRole("button", { name: "이모지 💡" }).click();
  });
  await decorate("엉뚱한 아이디어", async (p) => {
    await toolbar().getByRole("button", { name: "이모지" }).click();
    await p.getByRole("button", { name: "이모지 🚀" }).click();
  });
  await decorate("실현 가능성", async () => {
    await toolbar().getByRole("button", { name: "체크박스" }).click();
  });
  await decorate("기대 효과", async () => {
    await toolbar().getByRole("button", { name: "체크박스" }).click();
  });
  await page.getByRole("checkbox", { name: "완료 표시" }).first().click();
  await decorate("다음 단계", async (p) => {
    await toolbar().getByRole("button", { name: "아이콘" }).click();
    await p.getByRole("button", { name: "아이콘 목표" }).click();
  });
  await decorate("담당자와 기한", async (p) => {
    await toolbar().getByRole("button", { name: "메모" }).click();
    await p.getByRole("textbox", { name: "메모" }).fill("다음 주 월요일 회의에서 정하기");
    await p.getByRole("button", { name: "메모 저장" }).click();
  });
  // A new idea typed in.
  await node(page, "아이디어 2").click();
  await page.keyboard.press("Tab");
  await page.keyboard.type("SNS 짧은 영상 시리즈");
  await page.keyboard.press("Enter");

  // 1) Default theme, desktop, a node selected with its toolbar.
  await node(page, "아이디어 1").click();
  await settle(page);
  await shot(page, "editor-desktop");

  // 2) Two people editing: bob selects a node and moves his pointer.
  const bobCtx = await browser.newContext(ctxOpts);
  const bob = await bobCtx.newPage();
  await login(bob, E2E_USERS.bob);
  await openMap(bob, mapId);
  await node(bob, "걱정되는 점").click();
  const b = (await node(bob, "비용과 시간").boundingBox())!;
  await bob.mouse.move(b.x + b.width + 30, b.y + 40, { steps: 6 });
  await node(page, "SNS 짧은 영상 시리즈").click();
  await page.waitForTimeout(900);
  await settle(page);
  await shot(page, "presence");
  await bobCtx.close();

  // 3) Kids theme.
  await req.patch("/api/account/profile", { data: { theme: "kids" } });
  await openMap(page, mapId);
  await node(page, "엉뚱한 아이디어").click();
  await settle(page);
  await shot(page, "editor-kids");
  await req.patch("/api/account/profile", { data: { theme: "default" } });

  // 4) Viewer.
  await req.post("/api/invites/map", { data: { mapId, username: E2E_USERS.bob.username, role: "viewer" } });
  const viewerCtx = await browser.newContext(ctxOpts);
  const viewer = await viewerCtx.newPage();
  await login(viewer, E2E_USERS.bob);
  await openMap(viewer, mapId);
  await node(viewer, "장점").click();
  await settle(viewer);
  await shot(viewer, "viewer");
  await viewerCtx.close();
  await ownerCtx.close();

  // 5) Tablet landscape: tap-selected node with the + button, then the long-press menu.
  const tabCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: true, isMobile: false });
  const tab = await tabCtx.newPage();
  await login(tab, owner);
  await openMap(tab, mapId);
  await node(tab, "장점").tap();
  await tab.waitForTimeout(400);
  await shot(tab, "tablet-selected");
  const cdp = await tabCtx.newCDPSession(tab);
  const c = (await node(tab, "실현 가능성").boundingBox())!;
  const x = c.x + c.width / 2;
  const y = c.y + c.height / 2;
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1 }] });
  await tab.waitForTimeout(700);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect(tab.getByRole("menu", { name: "노드 메뉴" })).toBeVisible();
  await tab.waitForTimeout(300);
  await shot(tab, "tablet-longpress-menu");
  await tab.getByRole("menuitem", { name: "꾸미기" }).tap();
  await tab.waitForTimeout(400);
  await shot(tab, "tablet-decorate");
  await tabCtx.close();
});
