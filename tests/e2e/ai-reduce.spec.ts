import { expect, test, type Page } from "@playwright/test";
import { E2E_USERS } from "./seed";

// The e2e server runs with AI_FAKE=1: the fake 가지 줄이기 merges each pair of neighbouring
// siblings into "A·B 통합" (refs in pair order) and keeps a lone last sibling.

const unique = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function login(page: Page) {
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel("아이디").fill(E2E_USERS.alice.username);
  await page.getByLabel("비밀번호").fill(E2E_USERS.alice.password);
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.getByTestId("whoami")).toBeVisible();
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
}

async function openNewMap(page: Page) {
  const res = await page.request.post("/api/maps", { data: { title: unique("줄이기맵"), templateKey: "blank" } });
  expect(res.status()).toBe(201);
  const mapId = (await res.json()).map.id as string;
  await page.goto(`/maps/${mapId}`);
  await expect(page.getByTestId("collab-status")).toHaveAttribute("data-status", "connected", { timeout: 15_000 });
  await expect(rootNode(page)).toBeVisible();
  return mapId;
}

const nodes = (page: Page) => page.getByTestId("mind-node");
const rootNode = (page: Page) => page.locator('[data-testid="mind-node"][data-root="true"]');
const node = (page: Page, text: string) => page.locator(`[data-testid="mind-node"][title="${text}"]`);

async function type(page: Page, key: " " | "Tab", text: string) {
  const box = page.getByRole("textbox", { name: "노드 텍스트" });
  await page.keyboard.press(key);
  await expect(box).toBeFocused();
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
  await expect(box).toHaveCount(0);
}

test("가지 줄이기 previews merges, 적용 merges nodes and moves comments; one undo restores the tree", async ({ page }) => {
  await login(page);
  const mapId = await openNewMap(page);
  await rootNode(page).click();
  await type(page, " ", "과일");
  await type(page, " ", "사과");
  await type(page, "Tab", "능금");
  await type(page, "Tab", "배");
  await expect(nodes(page)).toHaveCount(5);
  const appleId = (await node(page, "사과").getAttribute("data-node-id"))!;
  const neungId = (await node(page, "능금").getAttribute("data-node-id"))!;
  expect(appleId && neungId).toBeTruthy();

  // A comment on the node that will be merged away.
  const posted = await page.request.post("/api/comments", { data: { mapId, nodeId: neungId, body: "능금 댓글" } });
  expect(posted.status()).toBe(201);
  const commentId = (await posted.json()).comment.id as string;

  // A leaf has nothing to reduce: the toolbar button is disabled.
  await node(page, "배").click();
  await expect(page.getByRole("button", { name: "AI 가지 줄이기" })).toBeDisabled();

  await node(page, "과일").click();
  await page.getByRole("button", { name: "AI 가지 줄이기" }).click();
  const dialog = page.getByRole("dialog", { name: "AI 가지 줄이기" });
  const items = dialog.getByTestId("reduce-item");
  await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toHaveAttribute("data-kind", "merged");
  await expect(items.nth(0).getByTestId("reduce-from")).toHaveText("사과 + 능금");
  await expect(items.nth(0).locator("ins")).toHaveText("사과·능금 통합");
  await expect(items.nth(1)).toHaveAttribute("data-kind", "kept");
  await expect(nodes(page)).toHaveCount(5); // nothing changes before 적용

  const moved = page.waitForResponse((r) => r.url().includes("/api/comments/move"));
  await dialog.getByRole("button", { name: "적용" }).click();
  await expect(dialog).toHaveCount(0);
  expect((await moved).status()).toBe(200);
  await expect(nodes(page)).toHaveCount(4);
  await expect(node(page, "사과·능금 통합")).toHaveAttribute("data-node-id", appleId);
  await expect(node(page, "능금")).toHaveCount(0);

  const list = await (await page.request.get(`/api/comments?mapId=${mapId}`)).json();
  expect(list.comments.find((c: { id: string }) => c.id === commentId).nodeId).toBe(appleId);

  await page.keyboard.press("ControlOrMeta+z");
  await expect(nodes(page)).toHaveCount(5);
  await expect(node(page, "능금")).toHaveAttribute("data-node-id", neungId);
  await expect(node(page, "사과")).toHaveAttribute("data-node-id", appleId);
});

test("E on a branch opens 줄이기 ready; Enter runs it exactly once", async ({ page }) => {
  await login(page);
  await openNewMap(page);
  let calls = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().includes("/api/ai/")) calls++;
  });
  await rootNode(page).click();
  await type(page, " ", "가");
  await type(page, "Tab", "나");
  await rootNode(page).click();
  await page.keyboard.press("e");
  const dialog = page.getByRole("dialog", { name: "AI 가지 줄이기" });
  await expect(dialog.getByTestId("ai-ready")).toBeVisible();
  expect(calls).toBe(0);
  await page.keyboard.press("Enter");
  await expect(dialog.getByTestId("reduce-item")).toHaveCount(1);
  expect(calls).toBe(1);
  await dialog.getByRole("button", { name: "적용" }).click();
  await expect(nodes(page)).toHaveCount(2);
  await expect(node(page, "가·나 통합")).toBeVisible();
});
