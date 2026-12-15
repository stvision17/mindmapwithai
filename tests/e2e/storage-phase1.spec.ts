import { expect, test, type Page } from "@playwright/test";
import { E2E_USERS } from "./seed";

// 저장소 1단계 (spec 2026-12-15-external-storage): material originals and node attachments in our storage.

async function login(page: Page) {
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel("아이디").fill(E2E_USERS.alice.username);
  await page.getByLabel("비밀번호").fill(E2E_USERS.alice.password);
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.getByTestId("whoami")).toBeVisible();
}

const unique = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
const rootNode = (page: Page) => page.locator('[data-testid="mind-node"][data-root="true"]');
const saved = async (d: import("@playwright/test").Download) => {
  const chunks: Buffer[] = [];
  for await (const c of await d.createReadStream()) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
};

test("a meeting material's original downloads as uploaded", async ({ page }) => {
  test.skip(test.info().project.name !== "desktop", "one project is enough");
  await login(page);
  const proj = await (await page.request.post("/api/projects", { data: { name: unique("저장") } })).json();
  const projectId = (proj.project ?? proj).id as string;
  const made = await page.request.post("/api/meetings", { data: { projectId, title: "자료 회의", source: "upload", attendees: [] } });
  expect(made.status()).toBe(201);
  const id = (await made.json()).meeting.id as string;
  await page.goto(`/meetings/${id}`);
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);

  const text = "# 안건\n\n원본 그대로 받기";
  await page.getByLabel("자료 파일").setInputFiles({ name: "안건.md", mimeType: "text/markdown", buffer: Buffer.from(text) });
  // no Google settings in the e2e environment: no Drive button anywhere
  await expect(page.getByRole("button", { name: "내 드라이브에서" })).toHaveCount(0);
  const item = page.getByTestId("material-item").filter({ hasText: "안건.md" });
  await expect(item).toBeVisible();
  const [dl] = await Promise.all([page.waitForEvent("download"), item.getByRole("link", { name: "안건.md 원본 받기" }).click()]);
  expect(dl.suggestedFilename()).toBe("안건.md");
  expect((await saved(dl)).toString()).toBe(text);
});

test("a node attachment shows a clip on the node and downloads", async ({ page }) => {
  test.skip(test.info().project.name !== "desktop", "one project is enough");
  await login(page);
  const res = await page.request.post("/api/maps", { data: { title: unique("첨부맵"), templateKey: "blank" } });
  expect(res.status()).toBe(201);
  const mapId = (await res.json()).map.id as string;
  await page.goto(`/maps/${mapId}`);
  await expect(page.getByTestId("collab-status")).toHaveAttribute("data-status", "connected", { timeout: 15_000 });
  await rootNode(page).click();
  const linkButton = page.getByRole("toolbar", { name: "노드 꾸미기" }).getByRole("button", { name: "링크" });
  await linkButton.click();
  await page.getByLabel("첨부할 파일").setInputFiles({ name: "견적서.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
  const clip = rootNode(page).getByRole("link", { name: "첨부 파일 견적서.csv 받기" });
  await expect(clip).toBeVisible();
  // the open 링크 panel sits over the middle of the map: close it to reach the node
  await linkButton.click();
  await expect(page.getByLabel("첨부할 파일")).toHaveCount(0);
  const [dl] = await Promise.all([page.waitForEvent("download"), clip.click()]);
  expect(dl.suggestedFilename()).toBe("견적서.csv");
  expect((await saved(dl)).toString()).toBe("a,b\n1,2\n");

  // the attachment survives a reload (it is a node key in the shared document)
  await page.reload();
  await expect(rootNode(page).getByRole("link", { name: "첨부 파일 견적서.csv 받기" })).toBeVisible({ timeout: 15_000 });
});
