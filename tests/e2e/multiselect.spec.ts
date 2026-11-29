import { expect, test, type Locator, type Page } from "@playwright/test";
import { E2E_USERS, writeMapDoc } from "./seed";

// Feedback round 1, decision 4: multi-select. Ctrl(⌘)+click toggles, Shift+drag on empty
// canvas draws a selection box (a plain drag still pans), and the 선택 모드 toggle lets
// taps toggle nodes on touch. Delete removes every selected node in one undo step.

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

const nodes = (page: Page) => page.getByTestId("mind-node");
const rootNode = (page: Page) => page.locator('[data-testid="mind-node"][data-root="true"]');
const node = (page: Page, text: string) => page.locator(`[data-testid="mind-node"][title="${text}"]`);
const nodeText = (page: Page) => page.getByRole("textbox", { name: "노드 텍스트" });
const selected = (page: Page) => page.locator('[data-testid="mind-node"][data-selected="true"]');
const count = (page: Page) => page.getByTestId("selection-count");

/** A new map with root → 가, 나, 다 (가 and 다 on the right, 나 on the left). */
/** Root + 가, 나, 다 on a map stored like one from before map shapes (양쪽 펼침: 가 and 다 right, 나 left). */
async function mapWithThree(page: Page) {
  const title = unique("다중선택");
  const res = await page.request.post("/api/maps", { data: { title, templateKey: "blank" } });
  expect(res.status()).toBe(201);
  const mapId = (await res.json()).map.id as string;
  await writeMapDoc(mapId, `- ${title}`);
  await page.goto(`/maps/${mapId}`);
  await expect(page.getByTestId("collab-status")).toHaveAttribute("data-status", "connected", { timeout: 15_000 });
  await expect(rootNode(page)).toBeVisible();
  for (const t of ["가", "나", "다"]) {
    await rootNode(page).click();
    await page.keyboard.press(" ");
    await expect(nodeText(page)).toBeFocused();
    await page.keyboard.type(t);
    await page.keyboard.press("Enter");
    await expect(nodeText(page)).toHaveCount(0);
    await expect(node(page, t)).toBeVisible();
  }
  await expect(nodes(page)).toHaveCount(4);
}

async function viewportTranslate(page: Page) {
  return page.locator(".react-flow__viewport").evaluate((el) => {
    const m = new DOMMatrix(getComputedStyle(el).transform);
    return { x: m.e, y: m.f };
  });
}

async function box(n: Locator) {
  return (await n.boundingBox())!;
}

test.describe("desktop", () => {
  test.beforeEach(async ({ page }, info) => {
    test.skip(info.project.name !== "desktop", "mouse and keyboard: desktop only");
    await login(page);
    await mapWithThree(page);
  });

  test("Ctrl+click two nodes, Delete removes both, one Ctrl+Z restores both", async ({ page }) => {
    await node(page, "가").click();
    await node(page, "다").click({ modifiers: ["ControlOrMeta"] });
    await expect(selected(page)).toHaveCount(2);
    await expect(count(page)).toHaveText("2개 선택");
    await expect(node(page, "다")).toHaveAttribute("data-primary", "true");
    // Ctrl+click again takes a node back out; the primary falls back to the other one.
    await node(page, "나").click({ modifiers: ["ControlOrMeta"] });
    await expect(count(page)).toHaveText("3개 선택");
    await node(page, "나").click({ modifiers: ["ControlOrMeta"] });
    await expect(selected(page)).toHaveCount(2);
    await expect(node(page, "나")).toHaveAttribute("data-selected", "false");

    await page.keyboard.press("Delete");
    await expect(nodes(page)).toHaveCount(2);
    await expect(node(page, "가")).toHaveCount(0);
    await expect(node(page, "다")).toHaveCount(0);
    await expect(selected(page)).toHaveCount(1);

    await page.keyboard.press("ControlOrMeta+z");
    await expect(nodes(page)).toHaveCount(4);
    await expect(node(page, "가")).toBeVisible();
    await expect(node(page, "다")).toBeVisible();
    // That was the only step: the next undo takes back the last added node instead.
    await page.keyboard.press("ControlOrMeta+z");
    await expect(nodes(page)).toHaveCount(3);
  });

  test("when the primary disappears (undo), the remaining selected node becomes primary", async ({ page }) => {
    await node(page, "가").click();
    await node(page, "다").click({ modifiers: ["ControlOrMeta"] });
    await expect(node(page, "다")).toHaveAttribute("data-primary", "true");
    await page.keyboard.press("ControlOrMeta+z"); // takes back 다's creation
    await expect(node(page, "다")).toHaveCount(0);
    await expect(node(page, "가")).toHaveAttribute("data-primary", "true");
    await page.keyboard.press("Delete");
    await expect(node(page, "가")).toHaveCount(0);
    await expect(nodes(page)).toHaveCount(2);
    // The single delete moved the selection to the next sibling, as usual.
    await expect(selected(page)).toHaveCount(1);
    await expect(node(page, "나")).toHaveAttribute("data-primary", "true");
  });

  test("redo after the primary vanished brings it back unselected (no ghost primary)", async ({ page }) => {
    await node(page, "가").click();
    await node(page, "다").click({ modifiers: ["ControlOrMeta"] });
    await page.keyboard.press("ControlOrMeta+z"); // takes back 다's creation
    await expect(node(page, "다")).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+y");
    await expect(node(page, "다")).toBeVisible();
    await expect(node(page, "다")).toHaveAttribute("data-selected", "false");
    await expect(selected(page)).toHaveCount(1);
    await expect(node(page, "가")).toHaveAttribute("data-primary", "true");
    await page.keyboard.press("Delete");
    await expect(node(page, "가")).toHaveCount(0);
    await expect(node(page, "나")).toHaveAttribute("data-primary", "true");
  });

  test("the root is never deleted; a plain click goes back to one node; Esc clears", async ({ page }) => {
    await rootNode(page).click();
    await node(page, "나").click({ modifiers: ["ControlOrMeta"] });
    await expect(count(page)).toHaveText("2개 선택");
    await page.getByRole("button", { name: "선택한 노드 삭제" }).click();
    await expect(nodes(page)).toHaveCount(3);
    await expect(rootNode(page)).toBeVisible();

    await node(page, "가").click();
    await node(page, "다").click({ modifiers: ["ControlOrMeta"] });
    await expect(selected(page)).toHaveCount(2);
    await node(page, "가").click();
    await expect(selected(page)).toHaveCount(1);
    await expect(count(page)).toHaveCount(0);
    await node(page, "다").click({ modifiers: ["ControlOrMeta"] });
    await expect(selected(page)).toHaveCount(2);
    await page.keyboard.press("Escape");
    await expect(selected(page)).toHaveCount(0);
  });

  test("Shift+drag on empty canvas box-selects the nodes inside; a plain drag still pans", async ({ page }) => {
    const before = await viewportTranslate(page);
    const a = await box(node(page, "가"));
    const c = await box(node(page, "다"));
    const x0 = Math.min(a.x, c.x) - 16;
    const y0 = Math.min(a.y, c.y) - 16;
    const x1 = Math.max(a.x + a.width, c.x + c.width) + 16;
    const y1 = Math.max(a.y + a.height, c.y + c.height) + 16;

    await page.keyboard.down("Shift");
    await page.mouse.move(x0, y0);
    await page.mouse.down();
    await page.mouse.move(x1, y1, { steps: 10 });
    await expect(page.getByTestId("selection-box")).toBeVisible();
    await page.mouse.up();
    await page.keyboard.up("Shift");
    await expect(page.getByTestId("selection-box")).toHaveCount(0);
    expect(await viewportTranslate(page)).toEqual(before); // the box did not pan the canvas
    await expect(selected(page)).toHaveCount(2);
    await expect(node(page, "가")).toHaveAttribute("data-selected", "true");
    await expect(node(page, "다")).toHaveAttribute("data-selected", "true");
    await expect(count(page)).toHaveText("2개 선택");

    // A plain drag on empty canvas pans and draws no box.
    const pane = (await page.locator(".react-flow__pane").boundingBox())!;
    const px = pane.x + pane.width / 2;
    const py = pane.y + pane.height - 120;
    await page.mouse.move(px, py);
    await page.mouse.down();
    await page.mouse.move(px + 90, py - 40, { steps: 8 });
    await expect(page.getByTestId("selection-box")).toHaveCount(0);
    await page.mouse.up();
    await expect.poll(async () => (await viewportTranslate(page)).x).toBeGreaterThan(before.x + 40);

    // Delete takes both in one step.
    await page.keyboard.press("Backspace");
    await expect(nodes(page)).toHaveCount(2);
    await page.getByRole("button", { name: "실행 취소" }).click();
    await expect(nodes(page)).toHaveCount(4);
  });

  test("after a multi-select, dragging one node still reparents just that node", async ({ page }) => {
    await node(page, "가").click();
    await node(page, "나").click({ modifiers: ["ControlOrMeta"] });
    await expect(selected(page)).toHaveCount(2);
    const a = await box(node(page, "가"));
    const b = await box(node(page, "나"));
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 12 });
    await expect(node(page, "나")).toHaveAttribute("data-drop-target", "true");
    await page.mouse.up();
    const [aId, bId] = [await node(page, "가").getAttribute("data-node-id"), await node(page, "나").getAttribute("data-node-id")];
    await expect(page.getByRole("img", { name: `Edge from ${bId} to ${aId}` })).toHaveCount(1);
    await expect(selected(page)).toHaveCount(1);
    await expect(node(page, "가")).toHaveAttribute("data-selected", "true");
  });

  test("the help dialog lists the multi-select gestures", async ({ page }) => {
    await page.getByRole("button", { name: "단축키 도움말" }).click();
    const help = page.getByRole("dialog", { name: "단축키" });
    for (const label of ["노드를 하나씩 더하거나 빼기", "빈 곳을 끌어 상자 안의 노드 고르기", "터치: 버튼을 켜고 노드를 탭해서 고르기"]) {
      await expect(help.getByText(label, { exact: true })).toBeVisible();
    }
  });
});

test("touch: 선택 모드 lets taps pick several nodes and delete them in one step", async ({ page }, info) => {
  test.skip(!info.project.name.startsWith("tablet"), "touch: tablet projects only");
  await login(page);
  await mapWithThree(page);
  const toggle = page.getByRole("button", { name: "선택 모드" });
  await toggle.tap();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");

  // 다 (just added) is already selected; taps add to it.
  await expect(node(page, "다")).toHaveAttribute("data-selected", "true");
  await node(page, "가").tap();
  await expect(count(page)).toHaveText("2개 선택");
  await node(page, "나").tap();
  await expect(count(page)).toHaveText("3개 선택");
  // A second tap takes a node back out (and never opens the editor like a double tap).
  await page.waitForTimeout(100);
  await node(page, "다").tap();
  await expect(count(page)).toHaveText("2개 선택");
  await expect(nodeText(page)).toHaveCount(0);
  // A stray tap on empty canvas keeps the set.
  const pane = (await page.locator(".react-flow__pane").boundingBox())!;
  await page.touchscreen.tap(pane.x + pane.width / 2, pane.y + pane.height - 100);
  await expect(count(page)).toHaveText("2개 선택");

  await page.getByRole("button", { name: "선택한 노드 삭제" }).tap();
  await expect(nodes(page)).toHaveCount(2);
  await expect(node(page, "다")).toBeVisible();
  await page.getByRole("button", { name: "실행 취소" }).tap();
  await expect(nodes(page)).toHaveCount(4);

  // Off again: a tap selects just one node.
  await toggle.tap();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await node(page, "가").tap();
  await page.waitForTimeout(400);
  await node(page, "나").tap();
  await expect(selected(page)).toHaveCount(1);
  await expect(node(page, "나")).toHaveAttribute("data-selected", "true");
});
