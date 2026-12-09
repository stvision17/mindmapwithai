import { expect, test, type Page } from "@playwright/test";
import { E2E_USERS } from "./seed";

// Chromium with a fake microphone (STT_FAKE=1): recording creates the meeting map, as in meetings.spec.ts.
test.use({
  launchOptions: { args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] },
  permissions: ["microphone"],
});
test.describe.configure({ mode: "default" });
test.beforeEach(() => test.skip(test.info().project.name !== "desktop", "one project is enough"));

const unique = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function login(page: Page, u: { username: string; password: string }) {
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel("아이디").fill(u.username);
  await page.getByLabel("비밀번호").fill(u.password);
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.getByTestId("whoami")).toBeVisible();
}

async function newProject(page: Page): Promise<string> {
  const res = await page.request.post("/api/projects", { data: { name: unique("한목록") } });
  expect(res.status()).toBe(201);
  return (await res.json()).project.id as string;
}

async function newMeeting(page: Page, projectId: string, title: string): Promise<string> {
  const res = await page.request.post("/api/meetings", { data: { projectId, title, source: "live", attendees: [{ name: "김철수" }] } });
  expect(res.status()).toBe(201);
  return (await res.json()).meeting.id as string;
}

const status = (page: Page) => page.getByTestId("meeting-status");

/** Opens the meeting and starts recording; the meeting map is created at ready → recording. */
async function startRecording(page: Page, id: string) {
  await page.goto(`/meetings/${id}`);
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByRole("button", { name: "녹음 시작" }).click();
  await expect(page.getByTestId("record-bar")).toBeVisible({ timeout: 15_000 });
  await expect
    .poll(async () => (await (await page.request.get(`/api/meetings/${id}`)).json()).meeting.mapId, { timeout: 15_000 })
    .toBeTruthy();
}

async function endRecording(page: Page) {
  await page.getByTestId("record-bar").getByRole("button", { name: "회의 종료" }).click();
  await expect(status(page)).not.toHaveAttribute("data-status", "recording", { timeout: 30_000 });
}

test("a meeting's map shows once with 🎙 on /maps, the dashboard and the project page", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const title = unique("한줄회의");
  const id = await newMeeting(page, projectId, title);
  await startRecording(page, id);
  await endRecording(page);
  const mapTitle = `회의: ${title}`;
  // a meeting that never started has no map: it is a 🎙 row of its own
  const bare = unique("맵없는회의");
  const bareId = await newMeeting(page, projectId, bare);

  for (const [url, testId] of [
    ["/maps", "map-card"],
    ["/", "map-row"],
    [`/projects/${projectId}`, "map-card"],
    [`/projects/${projectId}?view=list`, "map-table-row"],
  ] as const) {
    await page.goto(url);
    const rows = page.getByTestId(testId).filter({ hasText: mapTitle });
    await expect(rows, url).toHaveCount(1);
    await expect(rows.getByTestId("meeting-badge")).toHaveAttribute("href", `/meetings/${id}`);
    // not done recording yet or done: the row itself opens the map
    await expect(rows.getByRole("link", { name: mapTitle, exact: true })).toHaveAttribute("href", /^\/maps\//);
    await expect(page.getByTestId("meeting-only-row").filter({ hasText: title })).toHaveCount(0);
    const only = page.getByTestId("meeting-only-row").filter({ hasText: bare });
    await expect(only, url).toHaveCount(1);
    await expect(only.getByRole("link").first()).toHaveAttribute("href", `/meetings/${bareId}`);
  }

  // the 🎙 badge sits above the row's stretched link: clicking it opens the meeting, not the map
  await page.goto("/");
  await page.getByTestId("map-row").filter({ hasText: mapTitle }).getByTestId("meeting-badge").click();
  await expect(page).toHaveURL(new RegExp(`/meetings/${id}$`));
});

test("clicking a recording meeting's row opens the meeting", async ({ page, context }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const title = unique("녹음중회의");
  const id = await newMeeting(page, projectId, title);
  await startRecording(page, id);
  try {
    const other = await context.newPage();
    await other.goto("/maps");
    const card = other.getByTestId("map-card").filter({ hasText: `회의: ${title}` });
    await expect(card).toHaveCount(1);
    await expect(card.getByRole("link", { name: `회의: ${title}`, exact: true })).toHaveAttribute("href", `/meetings/${id}`);
    await expect(card.getByTestId("meeting-badge")).toHaveAttribute("href", `/meetings/${id}`);
    await other.goto("/");
    const row = other.getByTestId("map-row").filter({ hasText: `회의: ${title}` });
    await expect(row.getByRole("link", { name: `회의: ${title}`, exact: true })).toHaveAttribute("href", `/meetings/${id}`);
    await other.close();
  } finally {
    await endRecording(page);
  }
});

test("/meetings?project=X redirects to the project page; /meetings to /maps", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  await page.goto(`/meetings?project=${projectId}`);
  await expect(page).toHaveURL(new RegExp(`/projects/${projectId}$`));
  await page.goto("/meetings");
  await expect(page).toHaveURL(/\/maps$/);
});

test("the sidebar has no 회의 item", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const nav = page.getByRole("navigation", { name: "주 메뉴" });
  await expect(nav.getByRole("link", { name: "홈", exact: true })).toBeVisible();
  await expect(nav.getByRole("link", { name: "회의", exact: true })).toHaveCount(0);
});

test("새로 만들기 offers 빈 맵, 녹음으로 시작, 파일 올리기", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  await page.goto(`/projects/${projectId}`);
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  const button = page.getByRole("button", { name: "새로 만들기" });
  // keyboard: Enter opens, Esc closes and focus returns to the button
  await button.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu", { name: "새로 만들기" });
  await expect(menu.getByRole("menuitem")).toHaveText(["빈 맵", "녹음으로 시작", "파일 올리기"]);
  // on a project page the meeting items keep the project
  await expect(menu.getByRole("menuitem", { name: "녹음으로 시작" })).toHaveAttribute("href", `/meetings/new?source=live&project=${projectId}`);
  await expect(menu.getByRole("menuitem", { name: "파일 올리기" })).toHaveAttribute("href", `/meetings/new?source=upload&project=${projectId}`);
  await expect(menu.locator("a[href]")).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(button).toBeFocused();

  await button.click();
  await menu.getByRole("menuitem", { name: "빈 맵" }).click();
  await expect(page.getByRole("dialog", { name: "새 맵 만들기" })).toBeVisible();
  await page.keyboard.press("Escape");

  // elsewhere no project is fixed
  await page.goto("/maps");
  await page.getByRole("button", { name: "새로 만들기" }).click();
  await expect(menu.getByRole("menuitem", { name: "파일 올리기" })).toHaveAttribute("href", "/meetings/new?source=upload");
  await page.goto("/");
  await page.getByRole("button", { name: "새로 만들기" }).click();
  await menu.getByRole("menuitem", { name: "녹음으로 시작" }).click();
  await page.waitForURL(/\/meetings\/new\?source=live$/);
  await expect(page.getByRole("button", { name: "녹음 시작" })).toBeVisible();
  await expect(page.getByRole("button", { name: "녹음 파일 올리기" })).toHaveCount(0);

  await page.goto(`/meetings/new?source=upload&project=${projectId}`);
  await expect(page.getByRole("button", { name: "녹음 파일 올리기" })).toBeVisible();
  await expect(page.getByRole("button", { name: "녹음 시작" })).toHaveCount(0);
});

test("/meetings/new?project= fixes that project; a project you can't use shows the notice", async ({ page, browser }) => {
  await login(page, E2E_USERS.alice);
  const name = unique("고정");
  const res = await page.request.post("/api/projects", { data: { name } });
  expect(res.status()).toBe(201);
  const projectId = (await res.json()).project.id as string;
  await page.goto(`/meetings/new?source=upload&project=${projectId}`);
  await expect(page.getByTestId("meeting-project")).toHaveText(name);
  await expect(page.getByRole("combobox", { name: "프로젝트" })).toHaveCount(0);

  // an admin who isn't a member may start one there (the API allows it): fixed to it, not another project
  const admin = await browser.newPage();
  await login(admin, E2E_USERS.admin);
  await admin.goto(`/meetings/new?project=${projectId}`);
  await expect(admin.getByTestId("meeting-project")).toHaveText(name);
  await admin.close();

  // a non-member gets the notice, never someone else's project
  const bob = await browser.newPage();
  await login(bob, E2E_USERS.bob);
  await bob.goto(`/meetings/new?project=${projectId}`);
  await expect(bob.getByTestId("meeting-no-project")).toContainText("이 프로젝트에서는 회의를 시작할 수 없어요");
  await expect(bob.getByRole("button", { name: "녹음 시작" })).toHaveCount(0);
  await bob.close();
});

test("Enter in the title starts the chosen source", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  for (const source of ["upload", "live"] as const) {
    await page.goto(`/meetings/new?source=${source}&project=${projectId}`);
    await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
    await page.getByPlaceholder("예: 주간 기획 회의").fill(unique("엔터"));
    const req = page.waitForRequest((r) => r.url().endsWith("/api/meetings") && r.method() === "POST");
    await page.getByPlaceholder("예: 주간 기획 회의").press("Enter");
    expect((await req).postDataJSON().source).toBe(source);
    await page.waitForURL(/\/meetings\/[0-9a-f-]{36}$/);
  }
});

test("a user without the meeting bundle sees the two meeting items disabled with the reason", async ({ page, browser }) => {
  const u = { username: unique("perm"), password: "perm-pass-1234" };
  const ctx = await browser.newContext();
  expect((await ctx.request.post("/api/account/signup", { data: { ...u, nickname: "권한" } })).status()).toBe(201);
  await ctx.request.post("/api/auth/sign-in/username", { data: { username: E2E_USERS.admin.username, password: E2E_USERS.admin.password } });
  const list = await (await ctx.request.get(`/api/admin/users?query=${u.username}`)).json();
  const id = list.users.find((x: { username: string }) => x.username === u.username).id as string;
  expect((await ctx.request.post(`/api/admin/users/${id}/approve`, { data: {} })).ok()).toBeTruthy();
  await ctx.close();

  await login(page, u);
  await page.goto("/maps");
  await page.getByRole("button", { name: "새로 만들기" }).click();
  const menu = page.getByRole("menu", { name: "새로 만들기" });
  for (const name of ["녹음으로 시작", "파일 올리기"]) {
    await expect(menu.getByRole("menuitem", { name })).toHaveAttribute("aria-disabled", "true");
  }
  // no working link anywhere in the menu (enabled items are <a href>)
  await expect(menu.locator("a[href]")).toHaveCount(0);
  await expect(page.getByTestId("meeting-off")).toHaveText("회의 기능 권한이 없어요. 관리자에게 요청하세요");
  await expect(menu.getByRole("menuitem", { name: "빈 맵" })).not.toHaveAttribute("aria-disabled", "true");
});

test("the dashboard has no horizontal overflow with 새로 만들기 closed or open", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  for (const width of [375, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
    expect(await overflow(), `closed at ${width}px`).toBeLessThanOrEqual(0);
    await page.getByRole("button", { name: "새로 만들기" }).click();
    const menu = page.getByRole("menu", { name: "새로 만들기" });
    await expect(menu).toBeVisible();
    expect(await overflow(), `open at ${width}px`).toBeLessThanOrEqual(0);
    const box = (await menu.boundingBox())!;
    expect(box.x, `menu left at ${width}px`).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, `menu right at ${width}px`).toBeLessThanOrEqual(width);
  }
});

test("deleting a meeting's map sends both to the trash with 🎙 회의 포함; restore brings both back", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const title = unique("휴지통회의");
  const id = await newMeeting(page, projectId, title);
  await startRecording(page, id);
  await endRecording(page);
  const mapTitle = `회의: ${title}`;

  await page.goto(`/projects/${projectId}`);
  const card = page.getByTestId("map-card").filter({ hasText: mapTitle });
  await card.getByRole("button", { name: "삭제" }).click();
  await card.getByRole("button", { name: "정말 삭제" }).click();
  await expect(page.getByTestId("map-card").filter({ hasText: mapTitle })).toHaveCount(0);
  // the meeting went with it: no meeting-only row left behind
  await expect(page.getByTestId("meeting-only-row").filter({ hasText: title })).toHaveCount(0);
  expect((await page.request.get(`/api/meetings/${id}`)).status()).toBe(404);

  await page.goto("/trash");
  const item = page.getByTestId("trash-item").filter({ hasText: mapTitle });
  await expect(item.getByTestId("trash-meeting")).toHaveText(/🎙 회의 포함/);
  await item.getByRole("button", { name: "복구" }).click();
  await expect(item).toHaveCount(0);

  expect((await page.request.get(`/api/meetings/${id}`)).status()).toBe(200);
  await page.goto(`/projects/${projectId}`);
  const back = page.getByTestId("map-card").filter({ hasText: mapTitle });
  await expect(back.getByTestId("meeting-badge")).toHaveAttribute("href", `/meetings/${id}`);
});

test("지우기 on the meeting page: a meeting without a map leaves the lists; one with a map goes to the trash with it", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  page.on("dialog", (d) => void d.accept());

  // an abandoned 「녹음으로 시작」: ready, no map, a meeting-only row
  const bare = unique("버린회의");
  const a = await newMeeting(page, projectId, bare);
  await page.goto("/maps");
  await expect(page.getByTestId("meeting-only-row").filter({ hasText: bare })).toHaveCount(1);
  await page.goto(`/meetings/${a}`);
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByRole("button", { name: "지우기" }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${projectId}$`));
  await page.goto("/maps");
  await expect(page.getByTestId("meeting-only-row").filter({ hasText: bare })).toHaveCount(0);
  await page.goto("/trash");
  await expect(page.getByTestId("trash-item").filter({ hasText: bare })).toHaveCount(0);

  // with its map: both go to the trash
  const title = unique("맵있는회의");
  const b = await newMeeting(page, projectId, title);
  await startRecording(page, b);
  await expect(page.getByRole("button", { name: "지우기" })).toHaveCount(0); // not while recording
  await endRecording(page);
  await page.getByRole("button", { name: "지우기" }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${projectId}$`));
  await expect(page.getByTestId("map-card").filter({ hasText: `회의: ${title}` })).toHaveCount(0);
  await page.goto("/trash");
  await expect(page.getByTestId("trash-item").filter({ hasText: `회의: ${title}` }).getByTestId("trash-meeting")).toHaveCount(1);
});

test("home 새로 만들기 defaults to the picked project", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  await newProject(page);
  const picked = await newProject(page);
  await page.goto(`/?project=${picked}`);
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByRole("button", { name: "새로 만들기" }).first().click();
  await page.getByRole("menuitem", { name: "빈 맵" }).click();
  const dialog = page.getByRole("dialog", { name: "새 맵 만들기" });
  await expect(dialog.getByLabel("프로젝트")).toHaveValue(picked);
});
