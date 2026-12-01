import { expect, test, type Page } from "@playwright/test";
import { E2E_USERS } from "./seed";

// The e2e server runs with AI_FAKE=1: a deterministic fake client, no network.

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
  const res = await page.request.post("/api/maps", { data: { title: unique("AI맵"), templateKey: "blank" } });
  expect(res.status()).toBe(201);
  const mapId = (await res.json()).map.id as string;
  await page.goto(`/maps/${mapId}`);
  await expect(page.getByTestId("collab-status")).toHaveAttribute("data-status", "connected", { timeout: 15_000 });
  await expect(rootNode(page)).toBeVisible();
  return mapId;
}

const nodes = (page: Page) => page.getByTestId("mind-node");
const rootNode = (page: Page) => page.locator('[data-testid="mind-node"][data-root="true"]');

test.beforeEach(async ({ page }) => {
  await login(page);
  await openNewMap(page);
});

test("가지 늘리기 shows preview and apply adds children", async ({ page }) => {
  await rootNode(page).click();
  await page.getByRole("button", { name: "AI 가지 늘리기" }).click();
  const dialog = page.getByRole("dialog", { name: "AI 가지 늘리기" });
  await expect(dialog.getByText("AI 아이디어 1")).toBeVisible();
  await expect(nodes(page)).toHaveCount(1);
  // Keys typed in the dialog never reach the editor shortcuts.
  await page.keyboard.press(" ");
  await expect(nodes(page)).toHaveCount(1);
  await dialog.getByRole("button", { name: "적용" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(nodes(page)).toHaveCount(6);
  await expect(nodes(page).filter({ hasText: "AI 아이디어 5" })).toBeVisible();
  // The keyboard still works on the canvas afterwards: Space adds a child.
  await rootNode(page).click();
  await page.keyboard.press(" ");
  await expect(page.getByRole("textbox", { name: "노드 텍스트" })).toBeFocused();
});

test("cancel leaves map unchanged", async ({ page }) => {
  await rootNode(page).click();
  await page.getByRole("button", { name: "AI 가지 늘리기" }).click();
  const dialog = page.getByRole("dialog", { name: "AI 가지 늘리기" });
  await expect(dialog.getByText("AI 아이디어 1")).toBeVisible();
  await dialog.getByRole("button", { name: "취소" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(nodes(page)).toHaveCount(1);
});

test("요약 opens a read-only preview", async ({ page }) => {
  await page.getByRole("button", { name: "AI 정리" }).click();
  await page.getByRole("menuitem", { name: "맵 요약" }).click();
  const dialog = page.getByRole("dialog", { name: "AI 맵 요약" });
  await expect(dialog.getByText("가짜 요약")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "복사" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(nodes(page)).toHaveCount(1);
});

test("가지 정리하기 previews groups and shortened labels; 적용 keeps node ids; one undo", async ({ page }) => {
  const long = "이건 정말로 쓸데없이 아주 길게 쓴 노드 이름이에요";
  const nodeText = page.getByRole("textbox", { name: "노드 텍스트" });
  await rootNode(page).click();
  for (const [key, text] of [[" ", "짧음"], ["Tab", long]] as const) {
    await page.keyboard.press(key);
    await expect(nodeText).toBeFocused();
    await page.keyboard.type(text);
    await page.keyboard.press("Enter");
    await expect(nodeText).toHaveCount(0);
  }
  await expect(nodes(page)).toHaveCount(3);
  const longId = await nodes(page).filter({ hasText: long }).getAttribute("data-node-id");

  await rootNode(page).click();
  await page.getByRole("button", { name: "AI 가지 정리하기" }).click();
  const dialog = page.getByRole("dialog", { name: "AI 가지 정리하기" });
  const items = dialog.getByTestId("organize-item");
  await expect(items).toHaveCount(3);
  await expect(items.nth(0)).toHaveAttribute("data-kind", "group");
  await expect(items.nth(0)).toContainText("AI 묶음");
  await expect(items.nth(1)).toHaveAttribute("data-kind", "kept");
  await expect(items.nth(2)).toHaveAttribute("data-kind", "shortened");
  await expect(items.nth(2).locator("del")).toHaveText(long);
  await expect(items.nth(2).locator("ins")).toHaveText(`${long.slice(0, 10)}…`);
  await expect(nodes(page)).toHaveCount(3); // nothing changes before 적용

  await dialog.getByRole("button", { name: "적용" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(nodes(page)).toHaveCount(4);
  const shortened = nodes(page).filter({ hasText: `${long.slice(0, 10)}…` });
  await expect(shortened).toBeVisible();
  expect(longId).toBeTruthy();
  await expect(shortened).toHaveAttribute("data-node-id", longId!);

  await page.keyboard.press("ControlOrMeta+z");
  await expect(nodes(page)).toHaveCount(3);
  await expect(nodes(page).filter({ hasText: long })).toBeVisible();
});

test("가지 늘리기 on a 검색 node: web search wording, source per idea, links applied", async ({ page }) => {
  const nodeText = page.getByRole("textbox", { name: "노드 텍스트" });
  await rootNode(page).click();
  await page.keyboard.press(" ");
  await expect(nodeText).toBeFocused();
  await page.keyboard.type("AI 뉴스 검색");
  await page.keyboard.press("Enter");
  await expect(nodeText).toHaveCount(0);
  const target = nodes(page).filter({ hasText: "AI 뉴스 검색" });
  await target.click();

  // Q opens the ready state, which says it searches the web; nothing is spent before 실행.
  await page.keyboard.press("q");
  const dialog = page.getByRole("dialog", { name: "AI 가지 늘리기" });
  await expect(dialog.getByTestId("ai-ready")).toContainText("웹을 검색해서");
  await dialog.getByRole("button", { name: "실행" }).click();

  const ideas = dialog.getByTestId("expand-idea");
  await expect(ideas).toHaveCount(5);
  // The fake cites a real result, a URL missing from the results, and a javascript: URL in turn.
  await expect(ideas.nth(0).getByTestId("idea-source")).toHaveText("example.com");
  await expect(ideas.nth(0).getByTestId("idea-source")).toHaveAttribute("href", "https://example.com/news/1");
  await expect(ideas.nth(1).getByTestId("idea-source")).toHaveCount(0);
  await expect(ideas.nth(1)).toContainText("출처 없음");
  await expect(ideas.nth(2).getByTestId("idea-source")).toHaveCount(0);
  await expect(ideas.nth(3).getByTestId("idea-source")).toHaveAttribute("href", "https://example.com/news/4");
  await expect(nodes(page)).toHaveCount(2);

  await dialog.getByRole("button", { name: "적용" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(nodes(page)).toHaveCount(7);
  const first = nodes(page).filter({ hasText: "AI 뉴스 검색 검색 결과 1" });
  await expect(first.getByRole("link", { name: "링크 열기" })).toHaveAttribute("href", "https://example.com/news/1");
  await expect(nodes(page).filter({ hasText: "AI 뉴스 검색 검색 결과 2" }).getByRole("link")).toHaveCount(0);
  await expect(nodes(page).filter({ hasText: "AI 뉴스 검색 검색 결과 3" }).getByRole("link")).toHaveCount(0);

  // One apply = one undo step.
  await page.keyboard.press("ControlOrMeta+z");
  await expect(nodes(page)).toHaveCount(2);

  // A toolbar or menu click on a 검색 node opens the same ready state: no paid call before 실행.
  const aiCalls: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().includes("/api/ai/")) aiCalls.push(r.url());
  });
  await target.click();
  await page.getByRole("button", { name: "AI 가지 늘리기" }).click();
  await expect(dialog.getByTestId("ai-ready")).toContainText("웹을 검색해서");
  await page.waitForTimeout(300);
  expect(aiCalls).toEqual([]);
  await dialog.getByRole("button", { name: "취소" }).click();
  await expect(dialog).toHaveCount(0);

  await target.click({ button: "right" });
  const menu = page.getByRole("menu", { name: "노드 메뉴" });
  await menu.getByRole("menuitem", { name: "AI 가지 늘리기" }).click();
  await expect(dialog.getByTestId("ai-ready")).toContainText("웹을 검색해서");
  await page.waitForTimeout(300);
  expect(aiCalls).toEqual([]);
  await dialog.getByRole("button", { name: "실행" }).click();
  await expect(dialog.getByTestId("expand-idea")).toHaveCount(5);
  expect(aiCalls).toHaveLength(1);
});

const LONG_A =
  "회의에서 내년 예산을 확정했습니다. 일정은 다음 주로 미루기로 했습니다. 담당자는 김 대리로 정했습니다. 다음 회의는 금요일 오후 세 시에 열기로 했습니다.";
const LONG_B =
  "새 제품의 출시일은 삼월 첫째 주로 잡았습니다. 홍보 자료는 디자인 팀이 맡기로 했습니다. 가격은 지난 제품과 같게 두기로 했습니다. 고객 설문은 출시 뒤 한 달 안에 합니다.";

/** Adds a child of the root with `text` (typed into the node editor). */
async function addRootChild(page: Page, text: string) {
  const nodeText = page.getByRole("textbox", { name: "노드 텍스트" });
  await rootNode(page).click();
  await page.keyboard.press(" ");
  await expect(nodeText).toBeFocused();
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
  await expect(nodeText).toHaveCount(0);
  return nodes(page).filter({ hasText: text.slice(0, 20) });
}

test("가지 정리하기 on long text: preview → 적용 → sub-branches, short title, 원문 in the note; one undo", async ({ page }) => {
  const target = await addRootChild(page, LONG_A);
  const id = await target.getAttribute("data-node-id");
  await target.click();
  await page.keyboard.press("w");
  const dialog = page.getByRole("dialog", { name: "AI 가지 정리하기" });
  await expect(dialog.getByTestId("ai-ready")).toContainText("긴 글을 내용 단위로 나눠");
  await dialog.getByRole("button", { name: "실행" }).click();

  // The fake splits by sentence and titles the node "요약: " + its first 8 characters.
  const title = `요약: ${LONG_A.slice(0, 8)}`;
  await expect(dialog.getByTestId("split-title").locator("ins")).toHaveText(title);
  await expect(dialog.getByTestId("split-item")).toHaveCount(4);
  await expect(dialog.getByTestId("split-item").first()).toHaveText(/회의에서 내년 예산을 확정했습니다\./);
  await expect(nodes(page)).toHaveCount(2); // nothing changes before 적용

  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(nodes(page)).toHaveCount(6);
  const renamed = page.locator(`[data-testid="mind-node"][data-node-id="${id}"]`);
  await expect(renamed).toContainText(title);
  await expect(nodes(page).filter({ hasText: "담당자는 김 대리로 정했습니다." })).toBeVisible();
  await expect(renamed.getByLabel("메모 있음")).toBeVisible();
  await renamed.click();
  await page.getByRole("toolbar", { name: "노드 꾸미기" }).getByRole("button", { name: "메모" }).click();
  await expect(page.getByRole("textbox", { name: "메모" })).toHaveValue(`원문: ${LONG_A}`);
  await rootNode(page).click();

  await page.keyboard.press("ControlOrMeta+z");
  await expect(nodes(page)).toHaveCount(2);
  await expect(nodes(page).filter({ hasText: LONG_A.slice(0, 20) })).toBeVisible();
});

test("가지 정리하기 with several long nodes selected: one call each, one preview, one apply", async ({ page }) => {
  const a = await addRootChild(page, LONG_A);
  const b = await addRootChild(page, LONG_B);
  await addRootChild(page, "짧은 가지");
  await a.click();
  await b.click({ modifiers: ["ControlOrMeta"] });
  await nodes(page).filter({ hasText: "짧은 가지" }).click({ modifiers: ["ControlOrMeta"] });
  await expect(page.getByTestId("selection-count")).toContainText("3");

  const aiCalls: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().includes("/api/ai/")) aiCalls.push(r.url());
  });
  await page.keyboard.press("w");
  const dialog = page.getByRole("dialog", { name: "AI 가지 정리하기" });
  await expect(dialog.getByTestId("ai-ready")).toContainText("2개");
  await expect(dialog.getByTestId("batch-skipped")).toContainText("짧은 가지 1개는 건너뛰었어요");
  await dialog.getByRole("button", { name: "실행" }).click();
  await expect(dialog.getByTestId("batch-part")).toHaveCount(2);
  await expect(dialog.getByTestId("split-item")).toHaveCount(8);
  expect(aiCalls).toHaveLength(2);

  await dialog.getByRole("button", { name: "적용" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(nodes(page)).toHaveCount(4 + 8);
  await expect(nodes(page).filter({ hasText: `요약: ${LONG_A.slice(0, 8)}` })).toBeVisible();
  await expect(nodes(page).filter({ hasText: `요약: ${LONG_B.slice(0, 8)}` })).toBeVisible();

  // Both nodes come back with one undo.
  await page.keyboard.press("ControlOrMeta+z");
  await expect(nodes(page)).toHaveCount(4);
});
