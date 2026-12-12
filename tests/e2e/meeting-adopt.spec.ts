import { expect, test, type Page } from "@playwright/test";
import { E2E_USERS } from "./seed";

// 음성회의로 전환 (spec 2026-12-11-meeting-existing-map): a map row starts a meeting on that map.

async function login(page: Page) {
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel("아이디").fill(E2E_USERS.alice.username);
  await page.getByLabel("비밀번호").fill(E2E_USERS.alice.password);
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.getByTestId("whoami")).toBeVisible();
}

test("음성회의로 전환: the row button opens 새 회의 on that map; the map then carries the meeting", async ({ page }) => {
  test.skip(test.info().project.name !== "desktop", "one project is enough");
  await login(page);
  const proj = await (await page.request.post("/api/projects", { data: { name: `전환${Date.now()}` } })).json();
  const projectId = (proj.project ?? proj).id as string;
  const title = `전환맵${Date.now().toString(36)}`;
  const made = await page.request.post("/api/maps", { data: { title, templateKey: "blank", projectId } });
  expect(made.status()).toBe(201);
  const mapId = (await made.json()).map.id as string;

  await page.goto(`/projects/${projectId}?view=list`);
  const row = page.getByRole("row").filter({ hasText: title });
  await row.getByRole("link", { name: "음성회의로 전환" }).click();
  await expect(page).toHaveURL(new RegExp(`/meetings/new\\?project=${projectId}&map=${mapId}`));
  await expect(page.getByRole("radio", { name: "기존 맵" })).toBeChecked();
  await expect(page.getByLabel("회의에 쓸 맵")).toHaveValue(mapId);
  await expect(page.getByLabel("회의 제목")).toHaveValue(title);

  await page.getByRole("button", { name: "녹음 파일 올리기" }).click();
  await expect(page).toHaveURL(/\/meetings\/[0-9a-f-]{36}$/);
  const meetingUrl = page.url();

  // the same map row now carries the meeting: no second map, no 전환 button
  await page.goto(`/projects/${projectId}?view=list`);
  const rows = page.getByRole("row").filter({ hasText: title });
  await expect(rows).toHaveCount(1);
  await expect(rows.getByRole("link", { name: "음성회의로 전환" })).toHaveCount(0);

  // in the form the map is listed but not choosable
  await page.goto(`/meetings/new?project=${projectId}`);
  await page.getByRole("radio", { name: "기존 맵" }).check();
  await expect(page.getByRole("option", { name: `${title} — 이미 회의 맵이에요` })).toBeDisabled();

  // deleting the meeting keeps the map, which can take a meeting again
  await page.goto(meetingUrl);
  let asked = "";
  page.once("dialog", (d) => {
    asked = d.message();
    void d.accept();
  });
  const deleted = page.waitForResponse((r) => r.request().method() === "DELETE" && r.url().includes("/api/meetings/"));
  await page.getByRole("button", { name: "지우기", exact: true }).first().click();
  expect((await deleted).ok()).toBe(true);
  expect(asked).toContain("맵은 그대로 남아요");
  await page.goto(`/projects/${projectId}?view=list`);
  const after = page.getByRole("row").filter({ hasText: title });
  await expect(after).toHaveCount(1);
  await expect(after.getByRole("link", { name: "음성회의로 전환" })).toHaveCount(1);
});
