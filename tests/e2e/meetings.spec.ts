import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Document, HeadingLevel, Packer, Paragraph } from "docx";
import { expect, test, type Browser, type Page } from "@playwright/test";
import pg from "pg";
import { E2E_USERS } from "./seed";
import { E2E_DB_NAME, E2E_PG_PORT } from "./global-setup";

// Chromium with a fake microphone that is granted without a prompt (STT_FAKE=1 turns every second into a line).
test.use({
  launchOptions: { args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] },
  permissions: ["microphone"],
});
// one recording after another per project (each holds a concurrency slot until it ends)
test.describe.configure({ mode: "default" });

/** Screenshots of the meeting page are written only when MEETING_SHOTS_DIR is set (desktop project). */
const SHOTS = process.env.MEETING_SHOTS_DIR;

async function login(page: Page, u: { username: string; password: string }) {
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel("아이디").fill(u.username);
  await page.getByLabel("비밀번호").fill(u.password);
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.getByTestId("whoami")).toBeVisible();
}

async function newProject(page: Page, name: string): Promise<string> {
  const proj = await (await page.request.post("/api/projects", { data: { name: `${name}${Date.now()}${Math.random().toString(36).slice(2, 6)}` } })).json();
  return (proj.project ?? proj).id as string;
}

async function newMeeting(page: Page, projectId: string, title: string, source: "live" | "upload" = "live"): Promise<string> {
  const res = await page.request.post("/api/meetings", {
    data: { projectId, title, source, attendees: [{ name: "김철수" }, { name: "이영희" }] },
  });
  expect(res.status()).toBe(201);
  return (await res.json()).meeting.id as string;
}

async function openMeeting(page: Page, id: string) {
  await page.goto(`/meetings/${id}`);
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
}

const status = (page: Page) => page.getByTestId("meeting-status");
const pane = (page: Page) => page.getByTestId("meeting-map-pane");
// Match the node's own text, not the whole node: a parent's fold button adds "−" to its textContent.
const mapNode = (page: Page, text: string | RegExp) => pane(page).getByTestId("mind-node").filter({ has: page.getByText(text) });

async function startRecording(page: Page) {
  await page.getByRole("button", { name: "녹음 시작" }).click();
  await expect(page.getByTestId("record-bar")).toBeVisible({ timeout: 15_000 });
}

/** Ends the recording and waits until the meeting left `recording` (its concurrency slot is free). */
async function endRecording(page: Page) {
  const end = page.getByTestId("record-bar").getByRole("button", { name: "회의 종료" });
  if (await end.isVisible().catch(() => false)) await end.click();
  await expect(status(page)).not.toHaveAttribute("data-status", "recording", { timeout: 30_000 });
}

/** A recorded meeting that reached `done` (fake STT job: 2 speakers, fake AI final report). */
async function recordToDone(page: Page, projectId: string, title: string): Promise<string> {
  const id = await newMeeting(page, projectId, title);
  await openMeeting(page, id);
  await startRecording(page);
  await expect(page.getByTestId("transcript-line").first()).toBeVisible({ timeout: 15_000 });
  await endRecording(page);
  await expect(status(page)).toHaveAttribute("data-status", "done", { timeout: 40_000 });
  return id;
}

function shot(page: Page, name: string) {
  if (!SHOTS || test.info().project.name !== "desktop") return;
  fs.mkdirSync(SHOTS, { recursive: true });
  return page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
}

const portrait = () => test.info().project.name === "tablet-portrait";

test.describe("meeting pages", () => {
  test("editor records 3 s with fake mic, sees live lines, ends, reaches done with report", async ({ page }) => {
    test.skip(portrait(), "recording runs on desktop and tablet-landscape");
    await login(page, E2E_USERS.alice);
    const projectId = await newProject(page, "회의기록");
    // the new-meeting page: attendees, then 「녹음 시작」 opens the meeting already recording
    await page.goto(`/meetings/new?project=${projectId}`);
    await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
    await page.getByLabel("회의 제목").fill("주간 기획 회의");
    await page.getByLabel("참석자 이름 더하기").fill("김철수");
    await page.getByRole("button", { name: "더하기" }).click();
    await page.getByRole("button", { name: "녹음 시작" }).click();
    await expect(page).toHaveURL(/\/meetings\/[^/?]+$/, { timeout: 15_000 });
    await expect(page.getByTestId("record-bar")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("record-bar")).toContainText("녹음 중");
    await expect.poll(() => page.getByTestId("transcript-line").count(), { timeout: 15_000 }).toBeGreaterThanOrEqual(3);
    await expect(page.getByTestId("transcript")).toContainText("테스트 문장 1");
    await expect(page.getByTestId("report-panel")).toContainText("테스트 중간 요약", { timeout: 15_000 });
    await expect(mapNode(page, "테스트 주제 1")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("report-export")).toHaveCount(0); // no download until the final report exists
    await shot(page, "meeting-recording");

    await endRecording(page);
    await expect(status(page)).toHaveAttribute("data-status", "done", { timeout: 40_000 });
    await expect(status(page)).toHaveText("완료");
    await expect(page.getByTestId("report-panel")).toContainText("회의 보고서");
    await expect(page.getByTestId("report-panel")).toContainText("테스트 최종 요약");
    await expect(page.getByTestId("speaker-label").first()).toHaveText("화자1");
    // the export buttons: each link downloads a real file named after the meeting (Korean-safe header)
    for (const [f, label] of [["docx", "Word"], ["pptx", "PPT"], ["md", "Markdown"], ["hwpx", "한글"]] as const) {
      const link = page.getByTestId(`export-${f}`);
      await expect(link).toHaveText(label);
      const res = await page.request.get((await link.getAttribute("href"))!);
      expect(res.status()).toBe(200);
      expect(res.headers()["content-disposition"]).toContain(encodeURIComponent("주간 기획 회의"));
      const body = await res.body();
      if (f === "md") expect(body.toString("utf8")).toContain("테스트 최종 요약");
      else expect(body.subarray(0, 2).toString()).toBe("PK");
    }
    await expect(page.getByTestId("review-item")).toHaveCount(1);
    await expect(mapNode(page, "테스트 주제 1 (정리)")).toBeVisible({ timeout: 15_000 });
    await shot(page, "meeting-done");
  });

  test("viewer sees meeting but no record button; the map is read-only", async ({ page, browser }) => {
    test.skip(portrait(), "recording runs on desktop and tablet-landscape");
    await login(page, E2E_USERS.alice);
    const projectId = await newProject(page, "보기회의");
    await page.request.post("/api/invites/project", { data: { projectId, username: E2E_USERS.bob.username, role: "viewer" } });
    const id = await recordToDone(page, projectId, "보기 회의");

    const bob = await asUser(browser, E2E_USERS.bob);
    await openMeeting(bob, id);
    await expect(bob.getByRole("heading", { name: "보기 회의" })).toBeVisible();
    await expect(bob.getByText("보기 전용").first()).toBeVisible();
    await expect(bob.getByRole("button", { name: "녹음 시작" })).toHaveCount(0);
    await expect(bob.getByRole("button", { name: "이름 저장" })).toHaveCount(0);
    await expect(bob.getByTestId("transcript-line").first()).toBeVisible();
    const node = mapNode(bob, "회의: 보기 회의");
    await expect(node.first()).toBeVisible({ timeout: 15_000 });
    await expect(pane(bob).getByText("보기 전용")).toBeVisible();
    await node.first().click();
    await expect(pane(bob).getByRole("toolbar", { name: "노드 꾸미기" })).toHaveCount(0);
    await node.first().dblclick();
    await expect(pane(bob).getByLabel("노드 텍스트")).toHaveCount(0);
    await bob.context().close();
  });

  test("upload wav shows progress then 완료, and the map pane shows the meeting map", async ({ page }) => {
    test.skip(test.info().project.name !== "desktop", "one project is enough");
    const ffmpeg = ffmpegRuns();
    if (!ffmpeg) console.warn("[meetings.e2e] no runnable ffmpeg (FFMPEG_PATH or PATH): upload SKIPPED");
    test.skip(!ffmpeg, "ffmpeg not available");
    await login(page, E2E_USERS.alice);
    const projectId = await newProject(page, "업로드회의");
    const id = await newMeeting(page, projectId, "올린 회의", "upload");
    await openMeeting(page, id);
    await expect(pane(page).getByTestId("map-pane-empty")).toHaveText("받아쓰기가 끝나면 회의 맵이 만들어져요");
    await page.getByLabel("녹음 파일", { exact: true }).setInputFiles({ name: "회의.wav", mimeType: "audio/wav", buffer: wav(70) });
    await expect(page.getByRole("progressbar", { name: "업로드 진행" })).toBeVisible();
    await expect(page.getByTestId("upload-done")).toBeVisible({ timeout: 30_000 });
    await expect(status(page)).toHaveText("완료", { timeout: 40_000 });
    await expect(mapNode(page, "회의: 올린 회의")).toBeVisible({ timeout: 15_000 });
  });

  test("review: 직접 수정 applies typed words to the transcript", async ({ page }) => {
    test.skip(test.info().project.name !== "desktop", "one project is enough");
    const ffmpeg = ffmpegRuns();
    if (!ffmpeg) console.warn("[meetings.e2e] no runnable ffmpeg (FFMPEG_PATH or PATH): upload SKIPPED");
    test.skip(!ffmpeg, "ffmpeg not available");
    await login(page, E2E_USERS.alice);
    const projectId = await newProject(page, "검토수정");
    const id = await newMeeting(page, projectId, "검토 수정 회의", "upload");
    await openMeeting(page, id);
    await page.getByLabel("녹음 파일", { exact: true }).setInputFiles({ name: "회의.wav", mimeType: "audio/wav", buffer: wav(70) });
    await expect(status(page)).toHaveText("완료", { timeout: 70_000 });
    const item = page.getByTestId("review-item");
    await expect(item).toHaveCount(1);
    await item.getByRole("button", { name: "직접 수정" }).click();
    await item.getByLabel("고칠 말").fill("테스트수정");
    await item.getByRole("button", { name: "적용" }).click();
    await expect(page.getByTestId("transcript-line").filter({ hasText: "테스트수정" })).toHaveCount(1);
    await expect(item).toContainText("직접 고침");
  });

  test("term review: 수락 replaces 테스트 in the transcript", async ({ page }) => {
    test.skip(test.info().project.name !== "desktop", "one project is enough");
    const ffmpeg = ffmpegRuns();
    if (!ffmpeg) console.warn("[meetings.e2e] no runnable ffmpeg (FFMPEG_PATH or PATH): upload SKIPPED");
    test.skip(!ffmpeg, "ffmpeg not available");
    await login(page, E2E_USERS.alice);
    const projectId = await newProject(page, "용어검토");
    const id = await newMeeting(page, projectId, "용어 검토 회의", "upload");
    await openMeeting(page, id);
    await page.getByLabel("녹음 파일", { exact: true }).setInputFiles({ name: "회의.wav", mimeType: "audio/wav", buffer: wav(70) });
    await expect(status(page)).toHaveText("완료", { timeout: 70_000 });
    // the fake final pass lists one term: 테스트 → 테스트(용어), in both lines of the fake transcript
    const term = page.getByTestId("term-item");
    await expect(term).toHaveCount(1);
    await expect(term).toContainText("테스트(용어)");
    await expect(term).toContainText("(2곳)");
    await expect(page.getByTestId("review-list")).toContainText("받아쓰기 검토 2개");
    await term.getByRole("button", { name: "수락" }).click();
    await expect(term).toHaveAttribute("data-state", "accepted");
    await expect(term).toContainText("(0곳)");
    await expect(page.getByTestId("transcript-line").filter({ hasText: "테스트(용어) 문장" })).toHaveCount(2);
    await expect(page.getByTestId("report-panel")).toContainText("테스트(용어) 최종 요약");
    await term.getByRole("button", { name: "되돌리기" }).click();
    await expect(term).toHaveAttribute("data-state", "reverted");
    await expect(page.getByTestId("transcript-line").filter({ hasText: "테스트(용어)" })).toHaveCount(0);
  });

  test("schedule review: 승인 adds the item to the schedule page", async ({ page }) => {
    test.skip(test.info().project.name !== "desktop", "one project is enough");
    const ffmpeg = ffmpegRuns();
    if (!ffmpeg) console.warn("[meetings.e2e] no runnable ffmpeg (FFMPEG_PATH or PATH): upload SKIPPED");
    test.skip(!ffmpeg, "ffmpeg not available");
    await login(page, E2E_USERS.alice);
    const projectId = await newProject(page, "일정검토");
    const id = await newMeeting(page, projectId, "일정 검토 회의", "upload");
    await openMeeting(page, id);
    await page.getByLabel("녹음 파일", { exact: true }).setInputFiles({ name: "회의.wav", mimeType: "audio/wav", buffer: wav(70) });
    await expect(status(page)).toHaveText("완료", { timeout: 70_000 });
    const row = page.getByTestId("schedule-candidate");
    await expect(row).toHaveCount(1);
    await expect(row.getByLabel("일정 제목")).toHaveValue("일정 검토 회의 · 테스트 일정");
    await row.getByRole("button", { name: "승인", exact: true }).click();
    await expect(row).toHaveAttribute("data-state", "approved");
    // only this project's items: other tests leave their own 「제목」 boxes on alice's schedule
    await page.goto(`/schedule?project=${projectId}`);
    // the schedule table keeps each title in a text box, so check its value, not page text
    await expect(page.getByRole("textbox", { name: "제목", exact: true })).toHaveValue("일정 검토 회의 · 테스트 일정");
  });

  test("name speakers updates transcript labels and the map node", async ({ page }) => {
    test.skip(portrait(), "recording runs on desktop and tablet-landscape");
    await login(page, E2E_USERS.alice);
    const projectId = await newProject(page, "화자회의");
    await recordToDone(page, projectId, "화자 회의");
    await expect(mapNode(page, "화자1 발언")).toBeVisible({ timeout: 15_000 });
    const namer = page.getByTestId("speaker-namer");
    await expect(namer).toContainText("되돌아가지 않으니");
    // many-to-one: both speakers are the same person
    await namer.getByLabel("화자1 이름").selectOption({ label: "김철수" });
    await namer.getByLabel("화자2 이름").selectOption({ label: "김철수" });
    await namer.getByRole("button", { name: "이름 저장" }).click();
    await expect(namer.getByRole("status")).toHaveText("저장했어요");
    await expect(page.getByTestId("speaker-label")).toHaveText(["김철수", "김철수"]);
    await expect(mapNode(page, "김철수 발언")).toBeVisible({ timeout: 15_000 });
    await expect(mapNode(page, "화자1 발언")).toHaveCount(0);
  });

  test("meeting map appears beside the transcript and gains a branch; 확인함 clears the red", async ({ page }) => {
    test.skip(portrait(), "recording runs on desktop and tablet-landscape");
    await login(page, E2E_USERS.alice);
    const projectId = await newProject(page, "맵회의");
    const id = await newMeeting(page, projectId, "맵 회의");
    await openMeeting(page, id);
    await expect(pane(page).getByTestId("map-pane-empty")).toHaveText("녹음을 시작하면 회의 맵이 만들어져요");
    await startRecording(page);
    try {
      await expect(mapNode(page, "회의: 맵 회의")).toBeVisible({ timeout: 10_000 });
      // beside the transcript (two columns at this width)
      const t = await page.getByTestId("transcript").boundingBox();
      const p = await pane(page).boundingBox();
      expect(p!.x).toBeGreaterThan(t!.x + t!.width - 1);
      const topic = mapNode(page, /^테스트 주제 1$/);
      await expect(topic).toBeVisible({ timeout: 10_000 });
      await expect(topic).toHaveAttribute("data-flagged", "true");
      await expect(topic).toHaveAttribute("title", /확인 필요: 테스트 확인/);
      // --node-flag-bg (white theme); polled past the 150 ms colour transition
      await expect.poll(() => topic.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgb(253, 228, 228)");
      await topic.click();
      await expect(pane(page).getByTestId("flag-notice")).toContainText("확인 필요: 테스트 확인");
      // the note panel shows the reason first
      await pane(page).getByRole("button", { name: "메모", exact: true }).click();
      const notes = pane(page).getByRole("group", { name: "메모" });
      await expect(notes.getByTestId("flag-notice")).toContainText("확인 필요: 테스트 확인");
      await notes.getByRole("button", { name: "확인함" }).click();
      await expect(topic).not.toHaveAttribute("data-flagged", "true");
      await expect(notes.getByTestId("flag-notice")).toHaveCount(0);
      // the next refreshes leave the approved node alone (human-owned now)
      await expect(mapNode(page, /^테스트 주제 2$/)).toBeVisible({ timeout: 10_000 });
      await expect(topic).not.toHaveAttribute("data-flagged", "true");
    } finally {
      await endRecording(page);
    }
  });

  test("manual mode: after 직접 정리로 바꾸기 no 테스트 주제 branch appears", async ({ page }) => {
    test.skip(portrait(), "recording runs on desktop and tablet-landscape");
    await login(page, E2E_USERS.alice);
    const projectId = await newProject(page, "직접정리");
    const id = await newMeeting(page, projectId, "직접 정리 회의");
    await openMeeting(page, id);
    await startRecording(page);
    try {
      await expect(mapNode(page, "회의: 직접 정리 회의")).toBeVisible({ timeout: 10_000 });
      page.once("dialog", (d) => void d.accept());
      await pane(page).getByTestId("map-mode-switch").click();
      await expect(pane(page).getByTestId("map-mode-manual")).toHaveText("직접 정리 중");
      await expect(pane(page).getByTestId("map-mode-switch")).toHaveCount(0);
      // an interim that may have been in flight at the switch is dropped; once the report shows, the topics stay fixed
      await expect(page.getByTestId("report-panel")).toContainText("테스트 중간 요약", { timeout: 15_000 });
      const topics = mapNode(page, /^테스트 주제/);
      await page.waitForTimeout(1500);
      const before = await topics.count();
      await page.waitForTimeout(7000); // several more interim reports (MEETING_INTERIM_SEC=2)
      expect(await topics.count()).toBe(before);
      expect(before).toBeLessThanOrEqual(1);
    } finally {
      await endRecording(page);
    }
  });

  test("a meeting created with 맵: 직접 정리 never gets a 테스트 주제 branch", async ({ page }) => {
    test.skip(portrait(), "recording runs on desktop and tablet-landscape");
    await login(page, E2E_USERS.alice);
    const projectId = await newProject(page, "직접생성");
    await page.goto(`/meetings/new?project=${projectId}`);
    await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
    await page.getByLabel("회의 제목").fill("직접 생성 회의");
    await page.getByLabel("직접 정리").check();
    await page.getByRole("button", { name: "녹음 시작" }).click();
    await expect(page).toHaveURL(/\/meetings\/[^/?]+$/, { timeout: 15_000 });
    await expect(page.getByTestId("record-bar")).toBeVisible({ timeout: 15_000 });
    try {
      await expect(pane(page).getByTestId("map-mode-manual")).toHaveText("직접 정리 중");
      await expect(page.getByTestId("report-panel")).toContainText("테스트 중간 요약", { timeout: 15_000 });
      await page.waitForTimeout(5000);
      await expect(mapNode(page, /^테스트 주제/)).toHaveCount(0);
    } finally {
      await endRecording(page);
    }
    await expect(status(page)).toHaveAttribute("data-status", "done", { timeout: 40_000 });
    await expect(page.getByTestId("report-panel")).toContainText("테스트 최종 요약");
    await expect(mapNode(page, /^테스트 주제/)).toHaveCount(0);
  });

  test("fixing a red branch's text clears the red", async ({ page }) => {
    test.skip(portrait(), "recording runs on desktop and tablet-landscape");
    await login(page, E2E_USERS.alice);
    const projectId = await newProject(page, "고침회의");
    const id = await newMeeting(page, projectId, "고침 회의");
    await openMeeting(page, id);
    await startRecording(page);
    try {
      const topic = mapNode(page, /^테스트 주제 1$/);
      await expect(topic).toHaveAttribute("data-flagged", "true", { timeout: 12_000 });
      const nodeId = (await topic.getAttribute("data-node-id"))!;
      const mine = pane(page).locator(`[data-node-id="${nodeId}"]`);
      await mine.dblclick();
      const field = pane(page).getByLabel("노드 텍스트");
      await field.fill("내가 고친 주제");
      await field.press("Enter");
      await expect(mine).toHaveText(/내가 고친 주제/);
      await expect(mine).not.toHaveAttribute("data-flagged", "true");
      // two more refreshes: the first adds 테스트 주제 1 again, the second 테스트 주제 2
      await expect(mapNode(page, /^테스트 주제 2$/)).toBeVisible({ timeout: 12_000 });
      await expect(mine).toHaveText(/내가 고친 주제/);
      await expect(mine).not.toHaveAttribute("data-flagged", "true");
    } finally {
      await endRecording(page);
    }
  });

  test("map completion: banner shows counts; 되돌리기 removes 테스트 분류", async ({ page }) => {
    test.skip(test.info().project.name !== "desktop", "one project is enough");
    await login(page, E2E_USERS.alice);
    const projectId = await newProject(page, "맵완성");
    const id = await recordToDone(page, projectId, "맵 완성 회의");
    // the fake completion adds 테스트 분류 under the root and moves the first (ai) branch under it
    const banner = page.getByTestId("completion-banner");
    await expect(banner).toBeVisible({ timeout: 15_000 });
    await expect(banner).toHaveText(/^맵을 정리했어요: 카테고리 1 · 이동 1 · 통합 0/);
    await expect(mapNode(page, /^테스트 분류$/)).toBeVisible({ timeout: 15_000 });
    const dialogs: string[] = [];
    page.on("dialog", (d) => {
      dialogs.push(d.message());
      void d.accept();
    });
    await banner.getByRole("button", { name: "되돌리기" }).click();
    await expect(mapNode(page, /^테스트 분류$/)).toHaveCount(0, { timeout: 15_000 });
    await expect(banner).toContainText("맵 완성 전으로 되돌렸어요");
    expect(dialogs).toEqual(["맵 완성 뒤에 고친 내용도 함께 사라져요. 맵 완성 전으로 되돌릴까요?"]);

    // S7: the undo is recorded: after a reload the banner says so and offers no 되돌리기
    await openMeeting(page, id);
    await expect(banner).toContainText("맵 완성 전으로 되돌렸어요");
    await expect(banner.getByRole("button", { name: "되돌리기" })).toHaveCount(0);

    // R-g: the version is gone (deleted behind the page's back) while 되돌리기 is still offered (the undone mark taken
    // away here): 되돌리기 shows the route's message, nothing breaks
    const versionId = (await page.request.get(`/api/meetings/${id}`).then((r) => r.json())).report.completion.versionId as string;
    const client = new pg.Client({ connectionString: `postgres://postgres:postgres@localhost:${E2E_PG_PORT}/${E2E_DB_NAME}` });
    await client.connect();
    try {
      await client.query("DELETE FROM map_version WHERE id = $1", [versionId]);
      await client.query("UPDATE meeting_report SET completion = completion - 'undone' WHERE meeting_id = $1", [id]);
    } finally {
      await client.end();
    }
    await openMeeting(page, id);
    await banner.getByRole("button", { name: "되돌리기" }).click();
    await expect(banner.getByRole("alert")).toHaveText("버전을 찾을 수 없습니다");
    await expect(mapNode(page, /^회의: 맵 완성 회의$/)).toBeVisible();
  });

  test("W on a short leaf of the meeting map organizes its topic (targetId)", async ({ page }) => {
    test.skip(portrait(), "recording runs on desktop and tablet-landscape");
    await login(page, E2E_USERS.alice);
    const projectId = await newProject(page, "정리회의");
    const id = await newMeeting(page, projectId, "정리 회의");
    await openMeeting(page, id);
    await startRecording(page);
    let mapId = "";
    try {
      const topic = mapNode(page, /^테스트 주제 1$/);
      await expect(topic).toBeVisible({ timeout: 12_000 });
      mapId = (await page.request.get(`/api/meetings/${id}`).then((r) => r.json())).meeting.mapId;
      await topic.click();
      await page.keyboard.press("Space");
      const field = pane(page).getByLabel("노드 텍스트");
      await field.fill("내 메모");
      await field.press("Enter");
      const leaf = mapNode(page, /^내 메모$/);
      await expect(leaf).toBeVisible();
      await leaf.click();
      await page.keyboard.press("w");
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByTestId("ai-ready")).toBeVisible();
      await dialog.getByRole("button", { name: "실행" }).click();
      await expect(dialog.getByTestId("ai-target")).toContainText("테스트 주제 1");
      await expect(dialog.getByTestId("ai-target")).toContainText("상위 가지");
      await dialog.getByRole("button", { name: "적용" }).click();
      await expect(dialog).toHaveCount(0);
      await expect(mapNode(page, /^AI 묶음$/)).toBeVisible();
    } finally {
      await endRecording(page);
    }
    // applied to the topic: 테스트 주제 1 > AI 묶음 > 내 메모 (not under the leaf)
    await expect
      .poll(async () => {
        const md = await (await page.request.get(`/api/maps/${mapId}/export?format=md`)).text();
        const lines = md.split("\n");
        const at = lines.findIndex((l) => /테스트 주제 1/.test(l));
        const indent = (l: string) => l.length - l.trimStart().length;
        const group = lines.findIndex((l) => /AI 묶음/.test(l));
        const memo = lines.findIndex((l) => /내 메모/.test(l));
        return at >= 0 && group === at + 1 && indent(lines[group]) > indent(lines[at]) && memo === group + 1 && indent(lines[memo]) > indent(lines[group]);
      }, { timeout: 10_000 })
      .toBe(true);
  });

  test("unsent chunks show the banner on the list and the meeting page; 버리기 clears them without a leave prompt", async ({ page }) => {
    test.skip(test.info().project.name !== "desktop", "one project is enough");
    await login(page, E2E_USERS.alice);
    const projectId = await newProject(page, "남은녹음");
    const id = await newMeeting(page, projectId, "남은 녹음 회의");
    // one recorded second left on this device (as after a crash before the server acked it)
    await page.evaluate(async (meetingId) => {
      await new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("meeting-chunks", 1);
        open.onupgradeneeded = () => {
          const store = open.result.createObjectStore("chunks", { keyPath: ["meetingId", "seq"] });
          store.createIndex("byMeeting", "meetingId");
        };
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction("chunks", "readwrite");
          tx.objectStore("chunks").put({ meetingId, seq: 0, pcm: new ArrayBuffer(32000) });
          tx.oncomplete = () => {
            open.result.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      });
    }, id);
    const dialogs: string[] = [];
    page.on("dialog", (d) => {
      dialogs.push(d.type());
      void d.accept();
    });
    // the banner sits on top of the map lists (the project page and /maps)
    await page.goto(`/projects/${projectId}`);
    const listBanner = page.getByTestId("pending-uploads");
    await expect(listBanner).toContainText("남은 녹음 회의");
    await listBanner.getByRole("link", { name: "보내기" }).click();
    await expect(page).toHaveURL(new RegExp(`/meetings/${id}$`));
    const banner = page.getByTestId("pending-banner");
    await expect(banner).toContainText("1초");
    await banner.getByRole("button", { name: "버리기" }).click();
    await expect(page.getByRole("button", { name: "녹음 시작" })).toBeVisible();
    await expect(page.getByTestId("pending-banner")).toHaveCount(0);
    expect(dialogs).toEqual(["confirm"]);
    await page.goto(`/maps`);
    await expect(page.getByTestId("meeting-only-row").filter({ hasText: "남은 녹음 회의" })).toBeVisible();
    await expect(page.getByTestId("pending-uploads")).toHaveCount(0);
  });

  test("a URL alone never starts recording (?start=1 on a cold load)", async ({ page }) => {
    test.skip(portrait(), "recording runs on desktop and tablet-landscape");
    await login(page, E2E_USERS.alice);
    const projectId = await newProject(page, "주소회의");
    const id = await newMeeting(page, projectId, "주소 회의");
    await page.goto(`/meetings/${id}?start=1`);
    await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
    await expect(page.getByRole("button", { name: "녹음 시작" })).toBeVisible();
    await page.waitForTimeout(1500);
    await expect(page.getByTestId("record-bar")).toHaveCount(0);
    await expect(status(page)).toHaveAttribute("data-status", "ready");
    const detail = await (await page.request.get(`/api/meetings/${id}`)).json();
    expect(detail.meeting.status).toBe("ready");
  });

  test("narrow screens switch between 받아쓰기 and 맵", async ({ page }) => {
    test.skip(test.info().project.name !== "tablet-portrait", "the tabs are for narrow screens");
    await login(page, E2E_USERS.alice);
    const projectId = await newProject(page, "탭회의");
    const id = await newMeeting(page, projectId, "탭 회의");
    await openMeeting(page, id);
    const tabs = page.getByRole("tablist", { name: "회의 화면" });
    await expect(tabs.getByRole("tab", { name: "받아쓰기" })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("transcript")).toBeVisible();
    await expect(pane(page)).toHaveCount(0);
    await tabs.getByRole("tab", { name: "맵" }).click();
    await expect(pane(page).getByTestId("map-pane-empty")).toHaveText("녹음을 시작하면 회의 맵이 만들어져요");
    await expect(page.getByTestId("transcript")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "녹음 시작" })).toBeVisible();
  });

  test("a meeting without a map is a 🎙 row on its project page", async ({ page }) => {
    await login(page, E2E_USERS.alice);
    const projectId = await newProject(page, "목록회의");
    const id = await newMeeting(page, projectId, "목록에 보일 회의");
    await page.goto(`/projects/${projectId}`);
    await expect(page.getByRole("navigation", { name: "프로젝트 화면" }).getByRole("link", { name: "회의" })).toHaveCount(0);
    const row = page.getByTestId("meeting-only-row").filter({ hasText: "목록에 보일 회의" });
    await expect(row).toBeVisible();
    await expect(row.getByRole("link").first()).toHaveAttribute("href", `/meetings/${id}`);
  });

  test("materials: upload a .docx and an .md", async ({ page }) => {
    test.skip(test.info().project.name !== "desktop", "one project is enough");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "materials-"));
    try {
      const docx = path.join(dir, "안건.docx");
      fs.writeFileSync(
        docx,
        await Packer.toBuffer(
          new Document({
            sections: [{ children: [new Paragraph({ text: "가상 안건", heading: HeadingLevel.HEADING_1 }), new Paragraph({ text: "테스트 예산", bullet: { level: 0 } })] }],
          }),
        ),
      );
      const mdText = "# 가상 메모\n\n스테비전 KPI 대시보드";
      const md = path.join(dir, "메모.md");
      fs.writeFileSync(md, mdText);
      await login(page, E2E_USERS.alice);
      const projectId = await newProject(page, "자료회의");
      const id = await newMeeting(page, projectId, "자료 회의");
      await openMeeting(page, id);
      const panel = page.getByTestId("materials-panel");
      await expect(panel).toContainText("올린 자료가 없어요");
      await panel.getByLabel("자료 파일").setInputFiles(docx);
      await expect(panel.getByTestId("material-item").filter({ hasText: "안건.docx" })).toContainText(/\d+자/);
      await panel.getByLabel("자료 파일").setInputFiles(md);
      const item = panel.getByTestId("material-item").filter({ hasText: "메모.md" });
      await expect(item).toContainText(`${mdText.length}자`);
      // AI_FAKE: the first distinct word tokens become the key terms
      await expect(item.getByRole("list", { name: "핵심 용어" })).toContainText("스테비전");
      await expect(panel.getByTestId("material-item")).toHaveCount(2);
      // the list survives a reload (the meeting detail carries the materials)
      await openMeeting(page, id);
      await expect(page.getByTestId("material-item")).toHaveCount(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

async function asUser(browser: Browser, u: { username: string; password: string }): Promise<Page> {
  const ctx = await browser.newContext({ baseURL: test.info().project.use.baseURL, viewport: test.info().project.use.viewport ?? undefined });
  const p = await ctx.newPage();
  await login(p, u);
  return p;
}

function ffmpegRuns(): boolean {
  try {
    execFileSync(process.env.FFMPEG_PATH || "ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** PCM16 mono WAV, `sec` seconds of a 440 Hz tone at 16 kHz. */
function wav(sec: number): Buffer {
  const rate = 16_000;
  const n = rate * sec;
  const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + n * 2, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), 44 + i * 2);
  return b;
}
