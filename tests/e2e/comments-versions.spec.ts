import { expect, test, type Page } from "@playwright/test";
import { E2E_USERS } from "./seed";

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

async function createMap(page: Page): Promise<string> {
  const p = await page.request.post("/api/projects", { data: { name: unique("팀") } });
  expect(p.status()).toBe(201);
  const res = await page.request.post("/api/maps", {
    data: { projectId: (await p.json()).project.id, title: unique("맵"), templateKey: "blank" },
  });
  expect(res.status()).toBe(201);
  return (await res.json()).map.id as string;
}

async function openMap(page: Page, mapId: string) {
  await page.goto(`/maps/${mapId}`);
  await expect(page.getByTestId("collab-status")).toHaveAttribute("data-status", "connected", { timeout: 15_000 });
  await expect(rootNode(page)).toBeVisible();
}

const nodes = (page: Page) => page.getByTestId("mind-node");
const rootNode = (page: Page) => page.locator('[data-testid="mind-node"][data-root="true"]');

test("comment badge appears on node", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page);
  await openMap(page, mapId);
  await rootNode(page).click();
  await expect(rootNode(page)).toHaveAttribute("data-selected", "true");
  await expect(page.getByTestId("comment-badge")).toHaveCount(0);

  await page.getByRole("button", { name: "댓글", exact: true }).click();
  const panel = page.getByTestId("comments-panel");
  await expect(panel).toBeVisible();
  const box = panel.getByRole("textbox", { name: "댓글 쓰기" });
  await box.click();
  // Editor shortcuts must not fire while typing in the comment box.
  await page.keyboard.type("  첫 댓글 입니다");
  await page.keyboard.press("Tab");
  await expect(nodes(page)).toHaveCount(1);
  await expect(box).toHaveValue("  첫 댓글 입니다");
  await box.fill("첫 댓글 입니다");
  await panel.getByRole("button", { name: "댓글 달기" }).click();

  await expect(panel.getByTestId("comment-item")).toContainText("첫 댓글 입니다");
  await expect(rootNode(page).getByTestId("comment-badge")).toHaveText(/1/);

  // Resolving removes the badge; reopening brings it back.
  await panel.getByRole("button", { name: "해결", exact: true }).click();
  await expect(page.getByTestId("comment-badge")).toHaveCount(0);
  await panel.getByRole("button", { name: /해결된 댓글/ }).click();
  await panel.getByRole("button", { name: "다시 열기" }).click();
  await expect(rootNode(page).getByTestId("comment-badge")).toHaveText(/1/);

  // Delete (two-step).
  await panel.getByRole("button", { name: "댓글 삭제" }).click();
  await panel.getByRole("button", { name: "정말 삭제" }).click();
  await expect(page.getByTestId("comment-badge")).toHaveCount(0);
  await expect(panel.getByTestId("comment-item")).toHaveCount(0);
});

test("viewer can comment through the API but cannot save versions", async ({ page, browser }) => {
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page);
  const inv = await page.request.post("/api/invites/map", { data: { mapId, username: E2E_USERS.bob.username, role: "viewer" } });
  expect(inv.ok()).toBeTruthy();
  const ctx = await browser.newContext();
  const bob = await ctx.request.post("/api/auth/sign-in/username", {
    data: { username: E2E_USERS.bob.username, password: E2E_USERS.bob.password },
  });
  expect(bob.ok()).toBeTruthy();
  const post = await ctx.request.post("/api/comments", { data: { mapId, nodeId: "x", body: "보기 전용 댓글" } });
  expect(post.status()).toBe(201);
  expect((await ctx.request.post("/api/comments", { data: { mapId, nodeId: "x", body: "" } })).status()).toBe(400);
  expect((await ctx.request.post("/api/versions", { data: { mapId } })).status()).toBe(403);
  expect((await ctx.request.post("/api/versions/not-a-uuid/restore")).status()).toBe(404);
  await ctx.close();
});

test("save version then restore brings back deleted node", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page);
  await openMap(page, mapId);
  await rootNode(page).click();
  await page.keyboard.press(" ");
  await page.keyboard.type("지워질 생각");
  await page.keyboard.press("Enter");
  const doomed = nodes(page).filter({ hasText: "지워질 생각" });
  await expect(doomed).toBeVisible();
  await expect(page.getByTestId("collab-status")).toContainText("저장됨");

  await page.getByRole("button", { name: "버전 기록", exact: true }).click();
  const panel = page.getByTestId("versions-panel");
  await panel.getByRole("textbox", { name: /버전 이름/ }).fill("v-첫번째");
  await panel.getByRole("button", { name: "지금 버전 저장" }).click();
  const item = panel.getByTestId("version-item").filter({ hasText: "v-첫번째" });
  await expect(item).toBeVisible();

  // Delete the node, then restore.
  await page.getByRole("button", { name: "버전 기록 닫기" }).click();
  await doomed.click();
  await page.keyboard.press("Delete");
  await expect(doomed).toHaveCount(0);
  await expect(page.getByTestId("collab-status")).toContainText("저장됨");

  await page.getByRole("button", { name: "버전 기록", exact: true }).click();
  page.once("dialog", (d) => void d.accept());
  await panel.getByTestId("version-item").filter({ hasText: "v-첫번째" }).getByRole("button", { name: "이 버전으로 복원" }).click();
  await expect(nodes(page).filter({ hasText: "지워질 생각" })).toBeVisible({ timeout: 10_000 });
  await expect(panel.getByTestId("version-item").filter({ hasText: "복원 전 자동 저장" })).toBeVisible();
});
