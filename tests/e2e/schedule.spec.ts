import { expect, test, type Page } from "@playwright/test";
import { E2E_USERS } from "./seed";

type Cred = { username: string; password: string };
const unique = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const todayKst = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(new Date());
const plusDays = (n: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(new Date(Date.now() + n * 86_400_000));

async function login(page: Page, u: Cred) {
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel("아이디").fill(u.username);
  await page.getByLabel("비밀번호").fill(u.password);
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.getByTestId("whoami")).toBeVisible();
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
}

async function newProject(page: Page): Promise<string> {
  const p = await page.request.post("/api/projects", { data: { name: unique("팀") } });
  expect(p.status()).toBe(201);
  return (await p.json()).project.id;
}

async function newMap(page: Page, projectId: string, title = unique("맵")) {
  const res = await page.request.post("/api/maps", { data: { projectId, title, templateKey: "blank" } });
  expect(res.status()).toBe(201);
  return { id: (await res.json()).map.id as string, title };
}

async function addItem(page: Page, projectId: string, title: string, start = todayKst(), end = start) {
  const res = await page.request.post("/api/schedule", { data: { projectId, title, startDate: start, endDate: end } });
  expect(res.status()).toBe(201);
  return (await res.json()).item.id as string;
}

test("add item in 관리표 and see it on calendar", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const title = unique("기획안");
  // the old address lands on the home's table
  await page.goto(`/schedule?project=${projectId}`);
  await expect(page).toHaveURL(/\/\?/);
  expect(new URL(page.url()).searchParams.get("view")).toBe("table");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  const form = page.getByRole("form", { name: "일정 추가" });
  await form.getByLabel("새 일정 제목").fill(title);
  await form.getByRole("button", { name: "일정 추가" }).click();
  const row = page.getByTestId("schedule-row").filter({ has: page.locator(`input[value="${title}"]`) });
  await expect(row).toHaveCount(1);

  await page.getByRole("navigation", { name: "일정 보기" }).getByRole("link", { name: "달력" }).click();
  // the calendar is the home's default view
  await page.waitForURL((u) => !u.searchParams.has("view"));
  const cell = page.locator(`[data-testid="calendar-day"][data-day="${todayKst()}"]`);
  await expect(cell.getByTestId("schedule-entry").filter({ hasText: title }).filter({ visible: true })).toBeVisible();
});

test("inline status change persists", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const title = unique("작업");
  await addItem(page, projectId, title);
  await page.goto(`/schedule?project=${projectId}`);
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  const row = page.getByTestId("schedule-row").filter({ has: page.locator(`input[value="${title}"]`) });
  const patched = page.waitForResponse((r) => r.url().includes("/api/schedule/") && r.request().method() === "PATCH");
  await row.getByLabel("상태").selectOption("done");
  expect((await patched).status()).toBe(200);
  await page.reload();
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await expect(page.getByTestId("schedule-row").filter({ has: page.locator(`input[value="${title}"]`) }).getByLabel("상태")).toHaveValue("done");
  // status filter
  await page.getByRole("group", { name: "상태 필터" }).getByRole("button", { name: "예정" }).click();
  await expect(page.getByTestId("schedule-row")).toHaveCount(0);
});

test("맵 기록 보기 toggle hides map entries", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const m = await newMap(page, projectId);
  await page.goto(`/?project=${projectId}`);
  const sw = page.getByRole("switch", { name: "맵 기록 보기" });
  await expect(sw).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("calendar-entry").filter({ hasText: m.title }).filter({ visible: true })).toBeVisible();
  await sw.click();
  await page.waitForURL(/maps=0/);
  await expect(page.getByRole("switch", { name: "맵 기록 보기" })).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("calendar-entry")).toHaveCount(0);
});

test("/schedule?view=calendar&project=X&month=2026-11&maps=0 keeps every choice on home", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  await page.goto(`/schedule?view=calendar&project=${projectId}&month=2026-11&maps=0`);
  await expect(page).toHaveURL(/\/\?/);
  const sp = new URL(page.url()).searchParams;
  expect(Object.fromEntries(sp)).toEqual({ view: "calendar", project: projectId, month: "2026-11", maps: "0" });
  await expect(page.getByTestId("dash-calendar").getByRole("heading", { name: "2026년 11월" })).toBeVisible();
  await expect(page.getByRole("switch", { name: "맵 기록 보기" })).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("recent-project")).toHaveValue(projectId);
  // month links keep the project and the map toggle
  const next = new URL((await page.getByRole("link", { name: "다음 달" }).getAttribute("href"))!, page.url()).searchParams;
  expect(Object.fromEntries(next)).toEqual({ project: projectId, month: "2026-12", maps: "0" });
  // the project page's 일정 tab goes to the home table; the sidebar has no 일정 item
  await page.goto(`/projects/${projectId}`);
  await expect(page.getByRole("navigation", { name: "프로젝트 화면" }).getByRole("link", { name: "일정" })).toHaveAttribute("href", `/?project=${projectId}&view=table`);
  await expect(page.getByRole("navigation", { name: "주 메뉴" }).getByRole("link", { name: "일정", exact: true })).toHaveCount(0);
});

test("home 표 view adds an item with + 일정 and shows it", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const title = unique("홈일정");
  await page.goto(`/?project=${projectId}`);
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByRole("region", { name: "일정" }).getByRole("link", { name: "일정", exact: true }).click();
  await page.waitForURL(/view=table/);
  const form = page.getByRole("form", { name: "일정 추가" });
  // 「+ 일정」 puts the cursor in the title box, from the calendar and again on the table
  await expect(form.getByLabel("새 일정 제목")).toBeFocused();
  await form.getByLabel("새 일정 제목").blur();
  await page.getByRole("region", { name: "일정" }).getByRole("link", { name: "일정", exact: true }).click();
  await expect(form.getByLabel("새 일정 제목")).toBeFocused();
  await form.getByLabel("새 일정 제목").fill(title);
  await form.getByRole("button", { name: "일정 추가" }).click();
  await expect(page.getByTestId("schedule-row").filter({ has: page.locator(`input[value="${title}"]`) })).toHaveCount(1);
  await page.getByRole("navigation", { name: "일정 보기" }).getByRole("link", { name: "달력" }).click();
  await page.waitForURL((u) => !u.searchParams.has("view"));
  expect(new URL(page.url()).searchParams.get("project")).toBe(projectId);
  const cell = page.getByTestId("dash-calendar").locator(`[data-testid="calendar-day"][data-day="${todayKst()}"]`);
  await expect(cell.getByTestId("schedule-entry").filter({ hasText: title }).filter({ visible: true })).toBeVisible();
});

test("the project picker filters the calendar and the recent maps together", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const [a, b] = [await newProject(page), await newProject(page)];
  const [ma, mb] = [await newMap(page, a, unique("가맵")), await newMap(page, b, unique("나맵"))];
  const [ia, ib] = [unique("가일정"), unique("나일정")];
  await addItem(page, a, ia);
  await addItem(page, b, ib);
  await page.goto("/");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByTestId("recent-project").selectOption(a);
  await expect(page).toHaveURL(new RegExp(`project=${a}`));
  const today = page.getByTestId("dash-calendar").locator(`[data-testid="calendar-day"][data-day="${todayKst()}"]`);
  await expect(today.getByTestId("schedule-entry").filter({ hasText: ia }).filter({ visible: true })).toBeVisible();
  await expect(today.getByText(ib)).toHaveCount(0);
  await expect(page.getByTestId("recent-maps")).toContainText(ma.title);
  await expect(page.getByTestId("recent-maps")).not.toContainText(mb.title);
  // the table follows the same pick
  await page.getByRole("navigation", { name: "일정 보기" }).getByRole("link", { name: "표" }).click();
  await page.waitForURL(/view=table/);
  await expect(page.getByTestId("schedule-row").filter({ has: page.locator(`input[value="${ia}"]`) })).toHaveCount(1);
  await expect(page.getByTestId("schedule-row").filter({ has: page.locator(`input[value="${ib}"]`) })).toHaveCount(0);
  await expect(page.getByTestId("recent-project")).toHaveValue(a);
});

test("an unknown, malformed or someone else's project means no filter", async ({ page, browser }) => {
  await login(page, E2E_USERS.alice);
  const mine = await newProject(page);
  const title = unique("내것");
  await addItem(page, mine, title);
  const bob = await browser.newContext();
  const bp = await bob.newPage();
  await login(bp, E2E_USERS.bob);
  const theirs = await newProject(bp);
  await bob.close();
  for (const project of ["not-a-uuid", "00000000-0000-4000-8000-000000000000", theirs]) {
    await page.goto(`/?project=${encodeURIComponent(project)}&view=table`);
    await expect(page.getByTestId("recent-project")).toHaveValue("");
    await expect(page.getByTestId("schedule-row").filter({ has: page.locator(`input[value="${title}"]`) })).toHaveCount(1);
  }
});

test("/schedule never redirects off the site, whatever the params", async ({ page, baseURL }) => {
  await login(page, E2E_USERS.alice);
  for (const qs of ["project=%2F%2Fevil.example", "view=%2F%2Fevil.example&month=https%3A%2F%2Fevil.example", "maps=%0D%0ALocation%3A%20https%3A%2F%2Fevil.example", "project=..%2F..%2Fadmin"]) {
    await page.goto(`/schedule?${qs}`);
    const u = new URL(page.url());
    expect(u.origin).toBe(new URL(baseURL!).origin);
    expect(u.pathname).toBe("/");
  }
});

test("pick a project, then another: + 일정 adds to the one picked last", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const [a, b] = [await newProject(page), await newProject(page)];
  const title = unique("둘째");
  await page.goto(`/?view=table`);
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByTestId("recent-project").selectOption(a);
  await expect(page).toHaveURL(new RegExp(`project=${a}`));
  await page.getByTestId("recent-project").selectOption(b);
  await expect(page).toHaveURL(new RegExp(`project=${b}`));
  const form = page.getByRole("form", { name: "일정 추가" });
  await form.getByLabel("새 일정 제목").fill(title);
  await form.getByRole("button", { name: "일정 추가" }).click();
  await expect(page.getByTestId("schedule-row").filter({ has: page.locator(`input[value="${title}"]`) })).toHaveCount(1);
  const inB = await (await page.request.get(`/api/schedule?projectId=${b}&from=2000-01-01&to=2999-12-31`)).json();
  expect(inB.items.map((i: { title: string }) => i.title)).toContain(title);
});

test("calendar 🎙 meetings follow the project pick", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const [a, b] = [await newProject(page), await newProject(page)];
  const meet = async (projectId: string, title: string) => {
    const res = await page.request.post("/api/meetings", { data: { projectId, title, source: "live", attendees: [{ name: "김철수" }] } });
    expect(res.status()).toBe(201);
    // the stored instant is now, whatever the DB server's zone (a KST session once stored it 9h ahead)
    const id = (await res.json()).meeting.id as string;
    const createdAt = (await (await page.request.get(`/api/meetings/${id}`)).json()).meeting.createdAt as string;
    expect(Math.abs(Date.parse(createdAt) - Date.now())).toBeLessThan(5 * 60_000);
  };
  const [ta, tb] = [unique("가회의"), unique("나회의")];
  await meet(a, ta);
  await meet(b, tb);
  await page.goto(`/?project=${a}`);
  const today = page.getByTestId("dash-calendar").locator(`[data-testid="calendar-day"][data-day="${todayKst()}"]`);
  await expect(today.getByTestId("meeting-entry").filter({ hasText: ta }).first()).toBeAttached();
  await expect(today.getByTestId("meeting-entry").filter({ hasText: tb })).toHaveCount(0);
});

test("wide calendar on a short screen: a busy day still shows its first entry and its +N", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "the popover is the wide-screen layout");
  // 2030-04 has five weeks; at this height a cell holds a header row and one entry, not three rows
  await page.setViewportSize({ width: 1440, height: 780 });
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const day = "2030-04-10";
  for (let i = 0; i < 6; i++) await addItem(page, projectId, `${day}-${i}`, day);
  await page.goto(`/?project=${projectId}&month=2030-04`);
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  const cell = page.getByTestId("dash-calendar").locator(`[data-testid="calendar-day"][data-day="${day}"]`);
  const more = cell.locator("summary:visible");
  await expect(more).toContainText("+5개 더");
  const cb = (await cell.boundingBox())!;
  const inside = (b: { x: number; y: number; width: number; height: number }) =>
    b.x + b.width <= cb.x + cb.width + 1 && b.y + b.height <= cb.y + cb.height + 1; // not wrapped or cut
  expect(inside((await more.boundingBox())!)).toBe(true);
  expect(inside((await cell.locator(":scope > div > [data-testid=schedule-entry]").first().boundingBox())!)).toBe(true);
});

test("wide calendar: a busy day's popover lists the whole day and stays inside the calendar", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "the popover is the wide-screen layout");
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  // 2030-03 has six weeks: 03-02 is top-right, 03-31 bottom-left, 04-06 bottom-right
  const days = ["2030-03-02", "2030-03-31", "2030-04-06"];
  for (const day of days) for (let i = 0; i < 6; i++) await addItem(page, projectId, `${day}-${i}`, day);
  await page.goto(`/?project=${projectId}&month=2030-03`);
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  const calBox = (await page.getByTestId("dash-calendar").boundingBox())!;
  const cell = (day: string) => page.getByTestId("dash-calendar").locator(`[data-testid="calendar-day"][data-day="${day}"]`);
  for (const day of days) {
    const more = cell(day).locator("summary:visible");
    await expect(more).toContainText("+5개 더");
    // one whole entry inline; nothing partly cut
    const cb = (await cell(day).boundingBox())!;
    for (const e of await cell(day).locator(":scope > div > [data-testid=schedule-entry]").all()) {
      const b = await e.boundingBox();
      if (b && b.x < cb.x + cb.width) expect(b.y + b.height).toBeLessThanOrEqual(cb.y + cb.height + 1);
    }
    await more.click();
    const pop = cell(day).getByTestId("calendar-more-popover").filter({ visible: true });
    await expect(pop.getByTestId("schedule-entry")).toHaveCount(6);
    const p = (await pop.boundingBox())!;
    expect(p.x).toBeGreaterThanOrEqual(calBox.x - 1);
    expect(p.y).toBeGreaterThanOrEqual(calBox.y - 1);
    expect(p.x + p.width).toBeLessThanOrEqual(calBox.x + calBox.width + 1);
    expect(p.y + p.height).toBeLessThanOrEqual(calBox.y + calBox.height + 1);
    expect(p.y + p.height).toBeLessThanOrEqual(900);
    expect(await page.evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight)).toBeLessThanOrEqual(0);
    // Esc closes and hands focus back
    await page.keyboard.press("Escape");
    await expect(pop).toHaveCount(0);
    await expect(more).toBeFocused();
  }
  // one open at a time; a click outside closes it
  await cell(days[0]).locator("summary:visible").click();
  await cell(days[1]).locator("summary:visible").click();
  await expect(page.getByTestId("calendar-more-popover").filter({ visible: true })).toHaveCount(1);
  await page.getByRole("heading", { name: "최근 맵" }).click();
  await expect(page.getByTestId("calendar-more-popover").filter({ visible: true })).toHaveCount(0);
});

test("narrow calendar: +N개 더 opens in place and taps land where they're aimed", async ({ page }, info) => {
  test.skip(info.project.name !== "tablet-portrait", "the in-place list is the narrow layout");
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const maps = [];
  for (let i = 0; i < 5; i++) maps.push(await newMap(page, projectId));
  const linked = async (title: string, day: string, mapId: string) => {
    const res = await page.request.post("/api/schedule", { data: { projectId, title, startDate: day, endDate: day, mapId } });
    expect(res.status()).toBe(201);
  };
  // 2030-03-12: four entries (two inline, two behind 「+2개 더」); 03-19, a week below: one entry
  for (let i = 0; i < 4; i++) await linked(`바쁜날${i}`, "2030-03-12", maps[i].id);
  await linked("아랫날", "2030-03-19", maps[4].id);
  await page.goto(`/?project=${projectId}&month=2030-03`);
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  const cell = (day: string) => page.getByTestId("dash-calendar").locator(`[data-testid="calendar-day"][data-day="${day}"]`);
  const more = cell("2030-03-12").locator("summary:visible");
  await more.tap();
  await expect(more).toContainText("접기");
  // a tap below the open list: it stays open (no collapse shifting the rows), so the tap hits its target
  await cell("2030-03-19").getByTestId("schedule-entry").filter({ hasText: "아랫날" }).filter({ visible: true }).tap();
  await page.waitForURL(new RegExp(`/maps/${maps[4].id}`));
  await page.goBack();
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  // an entry inside the opened list
  await cell("2030-03-12").locator("summary:visible").tap();
  await cell("2030-03-12").getByTestId("schedule-entry").filter({ hasText: "바쁜날3" }).filter({ visible: true }).tap();
  await page.waitForURL(new RegExp(`/maps/${maps[3].id}`));
});

test("dashboard shows upcoming item", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const title = unique("곧마감");
  await addItem(page, projectId, title, plusDays(-1), plusDays(3));
  await page.goto("/");
  // alice's busy days may push it behind "+N개 더" (two entries per day on the dashboard)
  const today = page.getByTestId("dash-calendar").locator(`[data-testid="calendar-day"][data-day="${todayKst()}"]`);
  await expect(today).toContainText(new RegExp(`${title}|\\+\\d+개 더`));
});

test("viewers see the table read-only and cannot create", async ({ page, browser }) => {
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const title = unique("읽기");
  await addItem(page, projectId, title);
  const res = await page.request.post("/api/schedule", { data: { projectId, title: "x", startDate: "2026-02-30", endDate: "2026-03-01" } });
  expect(res.status()).toBe(400);
  const bob = await browser.newContext();
  const bp = await bob.newPage();
  await login(bp, E2E_USERS.bob);
  // not a member: nothing to read, nothing to add
  const outsider = await bp.request.post("/api/schedule", { data: { projectId, title: "x", startDate: todayKst(), endDate: todayKst() } });
  expect(outsider.status()).toBe(403);
  const list = await bp.request.get(`/api/schedule?projectId=${projectId}&from=2000-01-01&to=2999-12-31`);
  expect((await list.json()).items).toEqual([]);
  // a project viewer: still can't add through the API
  expect((await page.request.post("/api/invites/project", { data: { projectId, username: E2E_USERS.bob.username, role: "viewer" } })).ok()).toBeTruthy();
  const denied = await bp.request.post("/api/schedule", { data: { projectId, title: "x", startDate: todayKst(), endDate: todayKst() } });
  expect(denied.status()).toBe(403);
  // ...and the home table is read-only, with no add form and no 「+ 일정」 for that project
  await bp.goto(`/?project=${projectId}&view=table`);
  await expect(bp.locator("html[data-hydrated]")).toHaveCount(1);
  const row = bp.getByTestId("schedule-row").filter({ has: bp.locator(`input[value="${title}"]`) });
  await expect(row.getByLabel("제목")).toHaveAttribute("readonly", "");
  await expect(row.getByLabel("상태")).toBeDisabled();
  await expect(row.getByRole("button", { name: /일정 지우기/ })).toHaveCount(0);
  await expect(bp.getByRole("form", { name: "일정 추가" })).toHaveCount(0);
  await expect(bp.getByRole("region", { name: "일정" }).getByRole("link", { name: "일정", exact: true })).toHaveCount(0);
  await bp.goto(`/?project=${projectId}`);
  await expect(bp.getByTestId("dash-calendar")).toBeVisible();
  await expect(bp.getByRole("region", { name: "일정" }).getByRole("link", { name: "일정", exact: true })).toHaveCount(0);
  await bob.close();
});

test("dashboard: favorites lead the recent maps, and wide screens never scroll the page", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "one layout check is enough");
  await login(page, E2E_USERS.alice);
  const projectId = await newProject(page);
  const fav = await newMap(page, projectId, unique("즐겨"));
  const later = await newMap(page, projectId, unique("나중"));
  // enough maps that the list must cut rows off
  for (let i = 0; i < 14; i++) await newMap(page, projectId, unique("채움"));
  expect((await page.request.put(`/api/maps/${fav.id}/favorite`, { data: { on: true } })).ok()).toBeTruthy();
  await page.goto("/");
  const rows = page.getByTestId("recent-maps").locator("li");
  await expect(page.getByTestId("recent-maps")).toContainText(later.title);
  // alice may have other favorites from other tests: only the order of these two matters
  const texts = await rows.allTextContents();
  const at = (t: string) => texts.findIndex((x) => x.includes(t));
  expect(at(fav.title)).toBeGreaterThanOrEqual(0);
  expect(at(fav.title)).toBeLessThan(at(later.title));
  await expect(page.getByRole("heading", { name: "즐겨찾기" })).toHaveCount(0);
  await expect(page.getByTestId("dash-calendar").getByRole("region", { name: "달력" })).toBeVisible();
  // the page itself fits the 1440×900 viewport; panels scroll inside
  expect(await page.evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight)).toBeLessThanOrEqual(0);
  // no greeting; the calendar shares its height (nothing scrolls inside it)
  await expect(page.getByText(/안녕하세요/)).toHaveCount(0);
  const cal = page.getByTestId("dash-calendar");
  expect(await cal.evaluate((el) => [...el.querySelectorAll("*")].some((n) => n.scrollHeight > n.clientHeight + 1 && getComputedStyle(n).overflowY !== "visible" && getComputedStyle(n).overflowY !== "hidden"))).toBe(false);
  // recent maps start level with the project strip
  const top = async (id: string) => (await page.getByTestId(id).boundingBox())!.y;
  expect(Math.abs((await page.getByRole("heading", { name: "최근 맵" }).boundingBox())!.y - (await page.getByRole("heading", { name: "프로젝트", exact: true }).boundingBox())!.y)).toBeLessThan(40);
  expect(await top("dash-calendar")).toBeGreaterThan(await top("dash-project-row"));
  // recent maps never scroll; every row shown sits wholly inside the list
  const list = page.getByTestId("recent-maps");
  expect(await list.evaluate((el) => getComputedStyle(el).overflowY)).toBe("hidden");
  const box = (await list.boundingBox())!;
  for (const r of await rows.all()) {
    const b = await r.boundingBox();
    if (b && b.height > 2) expect(b.y + b.height).toBeLessThanOrEqual(box.y + box.height + 1);
  }
  // tabbing past the visible rows never scrolls the clipped list
  await rows.first().locator("a").focus();
  for (let i = 0; i < 20; i++) await page.keyboard.press("Tab");
  expect(await list.evaluate((el) => el.scrollTop)).toBe(0);
  const dir = process.env.DASH_SHOTS;
  if (dir) await page.screenshot({ path: `${dir}/dashboard-1440.png` });
  // the project dropdown narrows the list to that project
  await page.getByTestId("recent-project").selectOption(projectId);
  await expect(page).toHaveURL(new RegExp(`project=${projectId}`));
  await expect(rows).toHaveCount(16);
  await expect(rows.first()).toContainText(fav.title);
  // 표 view: still no page scroll; a long table scrolls inside its panel
  for (let i = 0; i < 12; i++) await addItem(page, projectId, unique("줄"));
  await page.goto(`/?project=${projectId}&view=table`);
  await expect(page.getByTestId("schedule-row")).toHaveCount(12);
  expect(await page.evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight)).toBeLessThanOrEqual(0);
  expect(await page.getByTestId("dash-table").evaluate((el) => el.scrollHeight > el.clientHeight && getComputedStyle(el).overflowY === "auto")).toBe(true);
});
