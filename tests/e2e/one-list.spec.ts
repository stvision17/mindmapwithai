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
  await expect(nav.getByRole("link", { name: "맵", exact: true })).toBeVisible();
  await expect(nav.getByRole("link", { name: "회의", exact: true })).toHaveCount(0);
});
