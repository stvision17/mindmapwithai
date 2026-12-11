import { expect, test, type Browser, type BrowserContext, type CDPSession, type Page } from "@playwright/test";
import { E2E_USERS, writeMapDoc } from "./seed";
import { TEMPLATES } from "@/lib/mindmap/templates";

type Cred = { username: string; password: string };
const unique = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function login(page: Page, u: Cred) {
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel("아이디").fill(u.username);
  await page.getByLabel("비밀번호").fill(u.password);
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.getByTestId("whoami")).toBeVisible();
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
}

async function adminContext(browser: Browser): Promise<BrowserContext> {
  const ctx = await browser.newContext();
  const r = await ctx.request.post("/api/auth/sign-in/username", {
    data: { username: E2E_USERS.admin.username, password: E2E_USERS.admin.password },
  });
  expect(r.ok()).toBeTruthy();
  return ctx;
}

/** A fresh active user (safe to ban without disturbing other specs). */
async function freshUser(browser: Browser): Promise<Cred & { id: string }> {
  const username = unique("ed");
  const password = "password-1234";
  const ctx = await adminContext(browser);
  const req = ctx.request;
  expect((await req.post("/api/account/signup", { data: { username, password, nickname: "편집자" } })).status()).toBe(201);
  const list = await (await req.get(`/api/admin/users?query=${username}`)).json();
  const id = list.users.find((u: { username: string }) => u.username === username).id as string;
  expect((await req.post(`/api/admin/users/${id}/approve`, { data: {} })).ok()).toBeTruthy();
  await ctx.close();
  return { username, password, id };
}

/** A new map; `shared` puts it in a fresh team project (maps in personal projects can't be shared). */
async function createMap(page: Page, o: { shared?: boolean; title?: string; templateKey?: string } = {}): Promise<string> {
  let projectId: string | undefined;
  if (o.shared) {
    const p = await page.request.post("/api/projects", { data: { name: unique("팀") } });
    expect(p.status()).toBe(201);
    projectId = (await p.json()).project.id;
  }
  const res = await page.request.post("/api/maps", {
    data: { projectId, title: o.title ?? unique("맵"), templateKey: o.templateKey ?? "blank" },
  });
  expect(res.status()).toBe(201);
  return (await res.json()).map.id as string;
}

async function inviteToMap(page: Page, mapId: string, username: string, role: "editor" | "viewer") {
  const res = await page.request.post("/api/invites/map", { data: { mapId, username, role } });
  expect(res.ok()).toBeTruthy();
}

async function openMap(page: Page, mapId: string) {
  await page.goto(`/maps/${mapId}`);
  await expect(page.getByTestId("collab-status")).toHaveAttribute("data-status", "connected", { timeout: 15_000 });
  await expect(rootNode(page)).toBeVisible();
}

const nodes = (page: Page) => page.getByTestId("mind-node");
const rootNode = (page: Page) => page.locator('[data-testid="mind-node"][data-root="true"]');
const nodeText = (page: Page) => page.getByRole("textbox", { name: "노드 텍스트" });

/** Adds a child of the selected node with the keyboard (Space) and names it. */
async function addChildByKeyboard(page: Page, text: string) {
  await page.keyboard.press(" ");
  await expect(nodeText(page)).toBeFocused();
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
  await expect(nodeText(page)).toHaveCount(0);
}

async function viewportScale(page: Page): Promise<number> {
  return page.locator(".react-flow__viewport").evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).a);
}

async function centerOf(page: Page, selector: ReturnType<Page["locator"]>) {
  const b = (await selector.boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

async function longPress(cdp: CDPSession, page: Page, x: number, y: number, ms = 700) {
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1 }] });
  await page.waitForTimeout(ms);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

const edgeBetween = async (page: Page, from: ReturnType<Page["locator"]>, to: ReturnType<Page["locator"]>) =>
  page.getByRole("img", { name: `Edge from ${await from.getAttribute("data-node-id")} to ${await to.getAttribute("data-node-id")}` });

test("desktop: Space adds child and typing goes straight into it", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page);
  await openMap(page, mapId);
  await rootNode(page).click();
  await expect(rootNode(page)).toHaveAttribute("data-selected", "true");
  // No waiting between Space and typing: the first character must not be lost.
  await page.keyboard.press(" ");
  await page.keyboard.type("아이디어 1");
  await page.keyboard.press("Enter");
  const first = nodes(page).filter({ hasText: "아이디어 1" });
  await expect(first).toBeVisible();
  await expect(first).toHaveAttribute("data-selected", "true"); // the new node stays selected
  // Chain: Space → type → Enter again makes a grandchild.
  await page.keyboard.press(" ");
  await page.keyboard.type("세부 생각");
  await page.keyboard.press("Enter");
  const second = nodes(page).filter({ hasText: "세부 생각" });
  await expect(second).toBeVisible();
  await expect(await edgeBetween(page, first, second)).toHaveCount(1);
  await expect(nodes(page)).toHaveCount(3);
  await expect(page.getByTestId("collab-status")).toContainText("저장됨");
});

test("desktop: Enter edits selected node", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page);
  await openMap(page, mapId);
  await rootNode(page).click();
  await addChildByKeyboard(page, "원래 글");
  const node = nodes(page).filter({ hasText: "원래 글" });
  await page.keyboard.press("Enter");
  await expect(nodeText(page)).toBeFocused();
  await expect(nodeText(page)).toHaveValue("원래 글");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("바뀐 글");
  await page.keyboard.press("Enter");
  await expect(nodes(page).filter({ hasText: "바뀐 글" })).toBeVisible();
  // Escape on an existing node puts the text back.
  await page.keyboard.press("Enter");
  await page.keyboard.type(" 덧붙임");
  await page.keyboard.press("Escape");
  await expect(nodeText(page)).toHaveCount(0);
  await expect(nodes(page).filter({ hasText: "바뀐 글" })).toHaveText("바뀐 글");
  await expect(node).toHaveCount(0);
  await expect(nodes(page)).toHaveCount(2);
});

test("desktop: Tab adds sibling and typing goes into it", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page);
  await openMap(page, mapId);
  await rootNode(page).click();
  // On the root (no siblings) Tab adds a child.
  await page.keyboard.press("Tab");
  await page.keyboard.type("첫째");
  await page.keyboard.press("Enter");
  const a = nodes(page).filter({ hasText: "첫째" });
  await expect(a).toBeVisible();
  // On a child Tab adds a sibling: another child of the root.
  await page.keyboard.press("Tab");
  await page.keyboard.type("둘째");
  await page.keyboard.press("Enter");
  const b = nodes(page).filter({ hasText: "둘째" });
  await expect(b).toBeVisible();
  await expect(await edgeBetween(page, rootNode(page), b)).toHaveCount(1);
  await expect(await edgeBetween(page, a, b)).toHaveCount(0);
  await expect(nodes(page)).toHaveCount(3);
});

test("desktop: Escape on new empty node removes it", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page);
  await openMap(page, mapId);
  await rootNode(page).click();
  await page.keyboard.press(" ");
  await expect(nodes(page)).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(nodes(page)).toHaveCount(1);
  await expect(rootNode(page)).toHaveAttribute("data-selected", "true");
  // Typed-but-not-committed text doesn't keep a brand-new node either.
  await page.keyboard.press("Tab");
  await page.keyboard.type("버릴 생각");
  await page.keyboard.press("Escape");
  await expect(nodes(page)).toHaveCount(1);
  // Nothing left to undo from those.
  await expect(page.getByRole("button", { name: "실행 취소" })).toBeDisabled();
});

test("desktop: two browser contexts see each other's edits", async ({ page, browser }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page, { shared: true });
  await inviteToMap(page, mapId, E2E_USERS.bob.username, "editor");

  const bobCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const bob = await bobCtx.newPage();
  try {
    await login(bob, E2E_USERS.bob);
    await openMap(bob, mapId);
    await openMap(page, mapId);

    await rootNode(page).click();
    await addChildByKeyboard(page, "함께 쓰는 노드");
    await expect(nodes(bob).filter({ hasText: "함께 쓰는 노드" })).toBeVisible({ timeout: 3_000 });

    // A's pointer over the canvas shows up on B's screen with A's nickname.
    const c = await centerOf(page, rootNode(page));
    await page.mouse.move(c.x + 120, c.y + 90, { steps: 4 });
    await page.mouse.move(c.x + 160, c.y + 110, { steps: 4 });
    await expect(bob.getByTestId("remote-cursor").filter({ hasText: E2E_USERS.alice.nickname })).toBeVisible({
      timeout: 3_000,
    });

    // And the other way round: B's edit reaches A.
    await nodes(bob).filter({ hasText: "함께 쓰는 노드" }).click();
    await addChildByKeyboard(bob, "밥의 생각");
    await expect(nodes(page).filter({ hasText: "밥의 생각" })).toBeVisible({ timeout: 3_000 });
    // A sees B's selection outline labelled with B's nickname.
    await expect(page.getByTestId("remote-selection").filter({ hasText: E2E_USERS.bob.nickname })).toBeVisible({
      timeout: 3_000,
    });
  } finally {
    await bobCtx.close();
  }
});

test("desktop: viewer sees 보기 전용 badge and no add button", async ({ page, browser }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page, { shared: true });
  await inviteToMap(page, mapId, E2E_USERS.bob.username, "viewer");

  const bobCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const bob = await bobCtx.newPage();
  try {
    await login(bob, E2E_USERS.bob);
    await openMap(bob, mapId);
    await expect(bob.getByText("보기 전용", { exact: true })).toBeVisible();
    await rootNode(bob).click();
    await expect(rootNode(bob)).toHaveAttribute("data-selected", "true");
    await expect(bob.getByRole("button", { name: "자식 추가" })).toHaveCount(0);
    await expect(bob.getByRole("toolbar", { name: "노드 꾸미기" })).toHaveCount(0);
    // Keyboard and double-click editing are off too.
    await bob.keyboard.press(" ");
    await bob.keyboard.press("Tab");
    await bob.keyboard.press("Enter");
    await rootNode(bob).dblclick();
    await expect(nodeText(bob)).toHaveCount(0);
    await expect(nodes(bob)).toHaveCount(1);
  } finally {
    await bobCtx.close();
  }
});

test("tablet-landscape: tap selects, + button adds child, long-press opens node menu", async ({ page }, info) => {
  test.skip(info.project.name !== "tablet-landscape", "tablet-landscape only");
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page);
  await openMap(page, mapId);

  await rootNode(page).tap();
  await expect(rootNode(page)).toHaveAttribute("data-selected", "true");
  const plus = page.getByRole("button", { name: "자식 추가" });
  await expect(plus).toBeVisible();
  const pb = (await plus.boundingBox())!;
  expect(pb.width).toBeGreaterThanOrEqual(44);
  expect(pb.height).toBeGreaterThanOrEqual(44);
  await plus.tap();
  await expect(nodes(page)).toHaveCount(2);
  await expect(nodeText(page)).toBeFocused();
  await page.keyboard.type("터치 아이디어");
  await page.keyboard.press("Enter");
  const child = nodes(page).filter({ hasText: "터치 아이디어" });
  await expect(child).toBeVisible();

  const cdp = await page.context().newCDPSession(page);
  const c = await centerOf(page, child);
  await longPress(cdp, page, c.x, c.y);
  const menu = page.getByRole("menu", { name: "노드 메뉴" });
  await expect(menu).toBeVisible();
  for (const item of ["자식 추가", "형제 추가", "삭제", "꾸미기", "댓글"]) {
    await expect(menu.getByRole("menuitem", { name: item })).toBeVisible();
  }
  await menu.getByRole("menuitem", { name: "형제 추가" }).tap();
  await expect(menu).toHaveCount(0);
  await expect(nodes(page)).toHaveCount(3);
  await page.keyboard.type("형제");
  await page.keyboard.press("Enter");

  // Double tap edits.
  const sib = nodes(page).filter({ hasText: "형제" });
  const s = await centerOf(page, sib);
  for (let i = 0; i < 2; i++) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: s.x, y: s.y, id: 1 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForTimeout(60);
  }
  await expect(nodeText(page)).toBeFocused();
  await expect(nodeText(page)).toHaveValue("형제");
});

test("tablet-landscape: pinch zoom changes viewport zoom", async ({ page }, info) => {
  test.skip(info.project.name !== "tablet-landscape", "tablet-landscape only");
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page);
  await openMap(page, mapId);
  const before = await viewportScale(page);

  const pane = (await page.locator(".react-flow__pane").boundingBox())!;
  const cx = pane.x + pane.width / 2;
  const cy = pane.y + pane.height * 0.75; // empty canvas, below the root
  const cdp = await page.context().newCDPSession(page);
  const pts = (d: number) => [
    { x: cx - d, y: cy, id: 1 },
    { x: cx + d, y: cy, id: 2 },
  ];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: pts(40) });
  for (let d = 50; d <= 200; d += 15) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: pts(d) });
    await page.waitForTimeout(16);
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect.poll(() => viewportScale(page)).toBeGreaterThan(before * 1.3);
});

test("undo removes last added node", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page);
  await openMap(page, mapId);
  await rootNode(page).click();
  await addChildByKeyboard(page, "첫째");
  await rootNode(page).click();
  await addChildByKeyboard(page, "둘째");
  await expect(nodes(page)).toHaveCount(3);

  await page.keyboard.press("ControlOrMeta+z");
  await expect(nodes(page)).toHaveCount(2);
  await expect(nodes(page).filter({ hasText: "둘째" })).toHaveCount(0);
  await expect(nodes(page).filter({ hasText: "첫째" })).toBeVisible();

  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(nodes(page).filter({ hasText: "둘째" })).toBeVisible();
});

test("real server: banned editor's editor goes to noAccess", async ({ page, browser }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  const u = await freshUser(browser);
  await login(page, u);
  const mapId = await createMap(page);
  await openMap(page, mapId);

  const admin = await adminContext(browser);
  try {
    const r = await admin.request.post(`/api/admin/users/${u.id}/ban`, { data: { banned: true, reason: "e2e" } });
    expect(r.ok()).toBeTruthy();
  } finally {
    await admin.close();
  }
  await expect(page.getByText("이 맵에 접근할 수 없습니다")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("collab-status")).toHaveCount(0);
});

test("reconnect after token expiry", async ({ page, context }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page);
  let tokenRequests = 0;
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/collab-token") tokenRequests++;
  });
  await page.clock.install();
  await openMap(page, mapId);
  const first = tokenRequests;
  expect(first).toBeGreaterThanOrEqual(1);
  const status = page.getByTestId("collab-status");

  await context.setOffline(true);
  await page.clock.fastForward("06:00"); // the 5-minute token is stale now; the idle socket is dropped
  await expect(status).toHaveAttribute("data-status", "offline", { timeout: 15_000 });
  await expect(status).toContainText("오프라인");

  await context.setOffline(false);
  await page.clock.fastForward("00:10");
  await expect(status).toHaveAttribute("data-status", "connected", { timeout: 20_000 });
  expect(tokenRequests).toBeGreaterThan(first);

  // Editing still works after the reconnect.
  await rootNode(page).click();
  await addChildByKeyboard(page, "다시 연결됨");
  await expect(nodes(page).filter({ hasText: "다시 연결됨" })).toBeVisible();
});

// 1×1 transparent PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

test("uploads: images only, editors upload, viewers can see, others cannot", async ({ page, browser }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page, { shared: true });
  const up = (p: Page, name: string, mimeType: string, buffer: Buffer) =>
    p.request.post("/api/uploads", { multipart: { mapId, file: { name, mimeType, buffer } } });

  const ok = await up(page, "../../evil.png", "image/png", PNG);
  expect(ok.status()).toBe(201);
  const { url } = await ok.json();
  expect(url).toMatch(new RegExp(`^/api/uploads/${mapId}/[a-f0-9]{32}\.png$`));
  const got = await page.request.get(url);
  expect(got.status()).toBe(200);
  expect(got.headers()["content-type"]).toBe("image/png");
  expect(got.headers()["x-content-type-options"]).toBe("nosniff");
  // the route's own sandbox CSP survives the global security headers from next.config.ts
  expect(got.headers()["content-security-policy"]).toContain("sandbox");
  expect(got.headers()["content-security-policy"]).toContain("default-src 'none'");
  expect(got.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(got.headers()["x-frame-options"]).toBe("DENY");

  // A script dressed up as a PNG is refused (magic bytes, not the mime type or name).
  expect((await up(page, "x.png", "image/png", Buffer.from("<svg onload=alert(1)>"))).status()).toBe(400);
  // Over 10MB.
  expect((await up(page, "big.png", "image/png", Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)]))).status()).toBe(413);

  const bobCtx = await browser.newContext();
  const bob = await bobCtx.newPage();
  try {
    await login(bob, E2E_USERS.bob);
    expect((await bob.request.get(url)).status()).toBe(404); // no access to the map
    await inviteToMap(page, mapId, E2E_USERS.bob.username, "viewer");
    expect((await bob.request.get(url)).status()).toBe(200);
    expect((await up(bob, "v.png", "image/png", PNG)).status()).toBe(403); // viewers can't upload
  } finally {
    await bobCtx.close();
  }
});

async function viewportTranslate(page: Page): Promise<{ x: number; y: number }> {
  return page.locator(".react-flow__viewport").evaluate((el) => {
    const m = new DOMMatrix(getComputedStyle(el).transform);
    return { x: m.e, y: m.f };
  });
}

/** New map (오른쪽 트리) with root → A, B: both to the right of the root, A above B. */
async function mapWithTwoChildren(page: Page) {
  const mapId = await createMap(page);
  await openMap(page, mapId);
  await rootNode(page).click();
  await addChildByKeyboard(page, "가지 A");
  await rootNode(page).click();
  await addChildByKeyboard(page, "가지 B");
  await expect(nodes(page)).toHaveCount(3);
  return { a: nodes(page).filter({ hasText: "가지 A" }), b: nodes(page).filter({ hasText: "가지 B" }) };
}

/** A now hangs under B: the branch line runs B → A, and deleting B takes A with it. */
async function expectAUnderB(page: Page, a: ReturnType<Page["locator"]>, b: ReturnType<Page["locator"]>) {
  const [aId, bId] = [await a.getAttribute("data-node-id"), await b.getAttribute("data-node-id")];
  await expect(page.getByRole("img", { name: `Edge from ${bId} to ${aId}` })).toHaveCount(1);
  await page.waitForTimeout(400); // the click right after a drop is swallowed on purpose
  await b.click();
  await page.keyboard.press("Delete");
  await expect(nodes(page)).toHaveCount(1);
}

test("desktop: drag a node onto another reparents it; dropping on empty canvas snaps back", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  await login(page, E2E_USERS.alice);
  const { a, b } = await mapWithTwoChildren(page);
  const before = await viewportTranslate(page);

  // To empty canvas: the node comes back to its place.
  const a0 = (await a.boundingBox())!;
  await page.mouse.move(a0.x + a0.width / 2, a0.y + a0.height / 2);
  await page.mouse.down();
  await page.mouse.move(a0.x + a0.width / 2 + 40, a0.y + 260, { steps: 8 });
  expect(await viewportTranslate(page)).toEqual(before); // the canvas did not pan with the node
  await page.mouse.up();
  await expect.poll(async () => (await a.boundingBox())!.y).toBeCloseTo(a0.y, 0);
  await expect(nodes(page)).toHaveCount(3);

  // Onto B: A becomes B's child.
  const bb = (await b.boundingBox())!;
  await page.mouse.move(a0.x + a0.width / 2, a0.y + a0.height / 2);
  await page.mouse.down();
  await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2, { steps: 12 });
  await expect(b).toHaveAttribute("data-drop-target", "true");
  expect(await viewportTranslate(page)).toEqual(before);
  await page.mouse.up();
  await expectAUnderB(page, a, b);
});

test("tablet-landscape: long-press then drag moves a node; one-finger drag on canvas pans", async ({ page }, info) => {
  test.skip(info.project.name !== "tablet-landscape", "tablet-landscape only");
  await login(page, E2E_USERS.alice);
  const { a, b } = await mapWithTwoChildren(page);
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", x?: number, y?: number) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: x === undefined ? [] : [{ x, y: y!, id: 1 }] });

  // One finger on empty canvas pans.
  const pane = (await page.locator(".react-flow__pane").boundingBox())!;
  const t0 = await viewportTranslate(page);
  const px = pane.x + pane.width / 2;
  const py = pane.y + pane.height - 120;
  await touch("touchStart", px, py);
  for (let i = 1; i <= 8; i++) await touch("touchMove", px + i * 10, py - i * 6);
  await touch("touchEnd");
  await expect.poll(async () => (await viewportTranslate(page)).x).toBeGreaterThan(t0.x + 40);

  // Long-press A, then drag it onto B without lifting the finger.
  const before = await viewportTranslate(page);
  const ac = await centerOf(page, a);
  const bc = await centerOf(page, b);
  await touch("touchStart", ac.x, ac.y);
  await page.waitForTimeout(650);
  for (let i = 1; i <= 12; i++) {
    await touch("touchMove", ac.x + ((bc.x - ac.x) * i) / 12, ac.y + ((bc.y - ac.y) * i) / 12);
    await page.waitForTimeout(16);
  }
  await expect(b).toHaveAttribute("data-drop-target", "true");
  expect(await viewportTranslate(page)).toEqual(before); // the finger moved the node, not the canvas
  await touch("touchEnd");
  await expect(page.getByRole("menu", { name: "노드 메뉴" })).toHaveCount(0);
  await expectAUnderB(page, a, b);
});

test("token endpoint hiccup is retried, not treated as lost access", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page);
  let calls = 0;
  await page.route("**/api/collab-token", async (route) => {
    calls++;
    if (calls === 1) await route.fulfill({ status: 503, body: "unavailable" });
    else await route.continue();
  });
  await openMap(page, mapId);
  expect(calls).toBeGreaterThanOrEqual(2);
  await expect(page.getByText("이 맵에 접근할 수 없습니다")).toHaveCount(0);
});

test("최근 수정 toggle outlines a just-edited branch orange and shows the tooltip", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page);
  await openMap(page, mapId);
  await rootNode(page).click();
  await addChildByKeyboard(page, "방금 쓴 글");
  const node = nodes(page).filter({ hasText: "방금 쓴 글" });
  await expect(node).not.toHaveAttribute("data-recent", /.+/); // off by default
  const toggle = page.getByRole("button", { name: "최근 수정" });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(node).toHaveAttribute("data-recent", "human");
  await expect(node).toHaveAttribute("title", /앨리스 · 방금|앨리스 · \d+분 전/);
  // remembered per browser
  await page.reload();
  await expect(page.getByTestId("collab-status")).toHaveAttribute("data-status", "connected", { timeout: 15_000 });
  await expect(page.getByRole("button", { name: "최근 수정" })).toHaveAttribute("aria-pressed", "true");
  await expect(nodes(page).filter({ hasText: "방금 쓴 글" })).toHaveAttribute("data-recent", "human");
  await page.getByRole("button", { name: "최근 수정" }).click();
  await expect(nodes(page).filter({ hasText: "방금 쓴 글" })).not.toHaveAttribute("data-recent", /.+/);
});

test("server stamp echo does not disturb typing in a node's text editor", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page);
  await openMap(page, mapId);
  await rootNode(page).click();
  await addChildByKeyboard(page, "가나");
  // Re-open right after commit (the stamp echo is in flight) and keep typing slowly across it.
  await page.keyboard.press("Enter");
  await expect(nodeText(page)).toBeFocused();
  await page.keyboard.press("End"); // opening selects all text; put the caret at the end
  await page.keyboard.type("다라마바", { delay: 120 });
  await expect(nodeText(page)).toHaveValue("가나다라마바");
  // the caret is still where it was: Home then type goes to the front
  await page.keyboard.press("Home");
  await page.keyboard.type("X", { delay: 60 });
  await expect(nodeText(page)).toHaveValue("X가나다라마바");
  await expect(nodeText(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(nodes(page).filter({ hasText: "X가나다라마바" })).toBeVisible();
  // edit again immediately, then wait for the second echo while the editor stays open
  await page.keyboard.press("Enter");
  await page.keyboard.press("End");
  await page.keyboard.type("끝");
  await page.waitForTimeout(800);
  await expect(nodeText(page)).toHaveValue("X가나다라마바끝");
  await expect(nodeText(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(nodes(page).filter({ hasText: "X가나다라마바끝" })).toBeVisible();
});

// ---- 디자인 적용 방식 (map shapes)

const byText = (page: Page, text: string) => page.locator(`[data-testid="mind-node"][title="${text}"]`);
const boxOf = async (l: ReturnType<Page["locator"]>) => (await l.boundingBox())!;
const shapeRadios = (page: Page) => page.getByRole("radiogroup", { name: "디자인 적용 방식" });

/** Selects a node and opens its 디자인 적용 방식 section in the bottom toolbar. */
async function openShapes(page: Page, n: ReturnType<Page["locator"]>) {
  await n.click();
  await expect(n).toHaveAttribute("data-selected", "true");
  await page.getByRole("toolbar", { name: "노드 꾸미기" }).getByRole("button", { name: "디자인 적용 방식" }).click();
  await expect(shapeRadios(page)).toBeVisible();
}

test("new map is 오른쪽 트리: everything sits right of the root; the root offers all six shapes", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  await login(page, E2E_USERS.alice);
  await openMap(page, await createMap(page, { templateKey: "brainstorm" }));
  await expect(nodes(page)).toHaveCount(14);
  const r = await boxOf(rootNode(page));
  for (const b of await nodes(page).all()) {
    if ((await b.getAttribute("data-root")) === "true") continue;
    expect((await boxOf(b)).x).toBeGreaterThan(r.x + r.width);
  }
  await openShapes(page, rootNode(page));
  await expect(shapeRadios(page).getByRole("radio")).toHaveText(["양쪽 펼침", "오른쪽 트리", "생선 가시", "위→아래 조직도", "방사형", "업무 흐름"]);
  await expect(shapeRadios(page).getByRole("radio", { name: "오른쪽 트리" })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("button", { name: "위 디자인 따르기" })).toHaveCount(0);
});

test("업무 흐름 on the root: an item's steps share one row left→right, items go down", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  await login(page, E2E_USERS.alice);
  await openMap(page, await createMap(page, { templateKey: "brainstorm" }));
  await openShapes(page, rootNode(page));
  await shapeRadios(page).getByRole("radio", { name: "업무 흐름" }).click();
  await expect(shapeRadios(page).getByRole("radio", { name: "업무 흐름" })).toHaveAttribute("aria-checked", "true");
  const steps = ["아이디어 1", "아이디어 2", "엉뚱한 아이디어"].map((t) => byText(page, t));
  await expect
    .poll(async () => {
      const b = await Promise.all(steps.map(boxOf));
      return Math.abs(b[1].y - b[0].y) < 1 && Math.abs(b[2].y - b[0].y) < 1 && b[0].x < b[1].x && b[1].x < b[2].x;
    })
    .toBe(true);
  const item = await boxOf(byText(page, "아이디어"));
  const next = await boxOf(byText(page, "장점"));
  expect(next.y).toBeGreaterThan((await boxOf(steps[0])).y);
  expect(Math.abs(next.x - item.x)).toBeLessThan(1);
  // The flow spine is drawn.
  await expect(page.getByRole("img", { name: "줄기" })).toHaveCount(1);
});

test("조직도 on a level-2 branch changes only that branch; 위 디자인 따르기 restores it", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  await login(page, E2E_USERS.alice);
  await openMap(page, await createMap(page, { templateKey: "brainstorm" }));
  const branch = byText(page, "아이디어");
  const kids = ["아이디어 1", "아이디어 2", "엉뚱한 아이디어"].map((t) => byText(page, t));
  await openShapes(page, branch);
  // Not on the root: no 양쪽 펼침 / 방사형, and it inherits 오른쪽 트리.
  await expect(shapeRadios(page).getByRole("radio")).toHaveText(["오른쪽 트리", "생선 가시", "위→아래 조직도", "업무 흐름"]);
  await expect(shapeRadios(page).getByRole("radio", { name: "오른쪽 트리" })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("button", { name: "위 디자인 따르기" })).toHaveCount(0);
  await shapeRadios(page).getByRole("radio", { name: "위→아래 조직도" }).click();
  await expect(shapeRadios(page).getByRole("radio", { name: "위→아래 조직도" })).toHaveAttribute("aria-checked", "true");
  await expect
    .poll(async () => {
      const b = await boxOf(branch);
      const k = await Promise.all(kids.map(boxOf));
      return k.every((x) => x.y > b.y + b.height) && Math.abs(k[1].y - k[0].y) < 1 && k[0].x < k[1].x;
    })
    .toBe(true);
  // Another branch keeps its right tree: its children to its right, stacked. (Its column may
  // move out: the org box widens the level-2 column.)
  const other = await boxOf(byText(page, "장점"));
  const otherKid = await boxOf(byText(page, "기대 효과"));
  expect(otherKid.x).toBeGreaterThan(other.x + other.width);
  expect((await boxOf(byText(page, "실현 가능성"))).y).toBeGreaterThan(otherKid.y);
  // 위 디자인 따르기 drops the branch's own shape.
  await page.getByRole("button", { name: "위 디자인 따르기" }).click();
  await expect(page.getByRole("button", { name: "위 디자인 따르기" })).toHaveCount(0);
  await expect(shapeRadios(page).getByRole("radio", { name: "오른쪽 트리" })).toHaveAttribute("aria-checked", "true");
  await expect
    .poll(async () => {
      const b = await boxOf(branch);
      const k = await Promise.all(kids.map(boxOf));
      return k.every((x) => x.x > b.x + b.width) && k[0].y < k[1].y;
    })
    .toBe(true);
});

test("디자인 적용 방식 in the node menu opens the shape choices", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  await login(page, E2E_USERS.alice);
  await openMap(page, await createMap(page, { templateKey: "brainstorm" }));
  await byText(page, "장점").click({ button: "right" });
  await page.getByRole("menu", { name: "노드 메뉴" }).getByRole("menuitem", { name: "디자인 적용 방식" }).click();
  await expect(shapeRadios(page)).toBeVisible();
  await expect(byText(page, "장점")).toHaveAttribute("data-selected", "true");
});

test("링크 in the node menu opens the link and PC path fields", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  await login(page, E2E_USERS.alice);
  await openMap(page, await createMap(page, { templateKey: "brainstorm" }));
  await byText(page, "장점").click({ button: "right" });
  await page.getByRole("menu", { name: "노드 메뉴" }).getByRole("menuitem", { name: "링크" }).click();
  await expect(page.getByRole("textbox", { name: "PC 경로" })).toBeVisible();
  await expect(byText(page, "장점")).toHaveAttribute("data-selected", "true");
});

test("a map from before shapes (no layout) still alternates sides as 양쪽 펼침", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page, { templateKey: "brainstorm" });
  await writeMapDoc(mapId, TEMPLATES.brainstorm.outline);
  await openMap(page, mapId);
  const r = await boxOf(rootNode(page));
  const [a, b, c, d] = await Promise.all(["아이디어", "장점", "걱정되는 점", "다음 단계"].map((t) => boxOf(byText(page, t))));
  expect(a.x).toBeGreaterThan(r.x + r.width);
  expect(b.x + b.width).toBeLessThan(r.x);
  expect(c.x).toBeGreaterThan(r.x + r.width);
  expect(d.x + d.width).toBeLessThan(r.x);
  await openShapes(page, rootNode(page));
  await expect(shapeRadios(page).getByRole("radio", { name: "양쪽 펼침" })).toHaveAttribute("aria-checked", "true");
});

test("desktop: a selected branch whose text is cut off shows the whole text", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page);
  await openMap(page, mapId);
  await rootNode(page).click();
  const long = "긴 글 시작 " + "회의에서 나온 이야기를 길게 적어 둔 가지입니다 ".repeat(6) + "끝부분";
  await addChildByKeyboard(page, long);
  const node = nodes(page).filter({ hasText: "긴 글 시작" });
  await expect(node).toHaveAttribute("data-selected", "true");
  // The whole text is in the tooltip and, while selected, in a bubble under the branch.
  await expect(node).toHaveAttribute("title", new RegExp("끝부분"));
  const full = node.getByTestId("node-full-text");
  await expect(full).toBeVisible();
  await expect(full).toHaveText(long.trim());
  // It stays clear of the bottom toolbar.
  const bar = page.locator(".react-flow__panel.bottom.center");
  await expect(bar).toBeVisible();
  await expect
    .poll(async () => {
      const f = (await full.boundingBox())!;
      return f.y + f.height <= (await bar.boundingBox())!.y;
    })
    .toBe(true);
  // Multi-select hides it.
  await rootNode(page).click({ modifiers: ["ControlOrMeta"] });
  await expect(page.getByTestId("node-full-text")).toHaveCount(0);
  // Short branches never show the bubble; deselecting hides it.
  await rootNode(page).click();
  await expect(page.getByTestId("node-full-text")).toHaveCount(0);
  await addChildByKeyboard(page, "짧은 글");
  await expect(page.getByTestId("node-full-text")).toHaveCount(0);
});

test("desktop: a PC path is saved trimmed, its folder icon copies it without selecting the node, 경로 빼기 removes it", async ({ page, context }, info) => {
  test.skip(info.project.name !== "desktop", "desktop only");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page);
  await openMap(page, mapId);
  await rootNode(page).click();
  await addChildByKeyboard(page, "견적 폴더");
  const node = nodes(page).filter({ hasText: "견적 폴더" });
  await expect(node).toHaveAttribute("data-selected", "true");
  const bar = page.getByRole("toolbar", { name: "노드 꾸미기" });
  await bar.getByRole("button", { name: "링크" }).click();
  await page.getByLabel("PC 경로").fill("  \\\\NAS\\영업\\견적 2026  ");
  await page.getByRole("button", { name: "경로 저장" }).click();
  const copy = node.getByRole("button", { name: "경로 복사" });
  await expect(copy).toHaveAttribute("title", "\\\\NAS\\영업\\견적 2026");
  await page.getByRole("button", { name: "닫기" }).click();

  await rootNode(page).click();
  await expect(rootNode(page)).toHaveAttribute("data-selected", "true");
  await copy.click();
  await expect(page.getByTestId("editor-toast")).toHaveText("경로를 복사했어요");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("\\\\NAS\\영업\\견적 2026");
  await expect(node).not.toHaveAttribute("data-selected", "true");
  await expect(rootNode(page)).toHaveAttribute("data-selected", "true");

  await node.click();
  if (!(await page.getByLabel("PC 경로").isVisible())) await bar.getByRole("button", { name: "링크" }).click();
  await page.getByRole("button", { name: "경로 빼기" }).click();
  await expect(node.getByRole("button", { name: "경로 복사" })).toHaveCount(0);
});
