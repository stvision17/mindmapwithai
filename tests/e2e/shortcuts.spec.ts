import { expect, test, type Locator, type Page } from "@playwright/test";
import { E2E_USERS, writeMapDoc } from "./seed";

// Feedback round 1 (2026-11-28): empty node = deleted, re-edit selects all, new shortcuts,
// key-opened AI waits for Enter, help dialog. The e2e server runs with AI_FAKE=1.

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

/** A new blank map; `legacy` stores it like a map from before map shapes (no layout: 양쪽 펼침). */
async function openNewMap(page: Page, o: { legacy?: boolean } = {}): Promise<string> {
  const title = unique("단축키맵");
  const res = await page.request.post("/api/maps", { data: { title, templateKey: "blank" } });
  expect(res.status()).toBe(201);
  const mapId = (await res.json()).map.id as string;
  if (o.legacy) await writeMapDoc(mapId, `- ${title}`);
  await page.goto(`/maps/${mapId}`);
  await expect(page.getByTestId("collab-status")).toHaveAttribute("data-status", "connected", { timeout: 15_000 });
  await expect(rootNode(page)).toBeVisible();
  return title;
}

const nodes = (page: Page) => page.getByTestId("mind-node");
const rootNode = (page: Page) => page.locator('[data-testid="mind-node"][data-root="true"]');
const node = (page: Page, text: string) => page.locator(`[data-testid="mind-node"][title="${text}"]`);
const nodeText = (page: Page) => page.getByRole("textbox", { name: "노드 텍스트" });
const undoBtn = (page: Page) => page.getByRole("button", { name: "실행 취소" });
const toast = (page: Page) => page.getByTestId("editor-toast");

async function select(page: Page, n: Locator) {
  await n.click();
  await expect(n).toHaveAttribute("data-selected", "true");
}

/** Adds a child (Space) or sibling (Tab) of the selected node and names it. */
async function add(page: Page, key: " " | "Tab", text: string) {
  await page.keyboard.press(key);
  await expect(nodeText(page)).toBeFocused();
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
  await expect(nodeText(page)).toHaveCount(0);
  await expect(node(page, text)).toBeVisible();
}

async function centerY(n: Locator) {
  const b = (await n.boundingBox())!;
  return b.y + b.height / 2;
}

test.beforeEach(async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "keyboard shortcuts: desktop only");
  await login(page);
});

test("empty fresh node: Enter removes it, leaving no undo step", async ({ page }) => {
  await openNewMap(page);
  await select(page, rootNode(page));
  await page.keyboard.press(" ");
  await expect(nodeText(page)).toBeFocused();
  await expect(nodes(page)).toHaveCount(2);
  await page.keyboard.press("Enter");
  await expect(nodes(page)).toHaveCount(1);
  await expect(rootNode(page)).toHaveAttribute("data-selected", "true");
  // Whitespace only counts as empty too.
  await page.keyboard.press("Tab");
  await page.keyboard.type("   ");
  await page.keyboard.press("Enter");
  await expect(nodes(page)).toHaveCount(1);
  await expect(undoBtn(page)).toBeDisabled();
});

test("empty fresh node: clicking away removes it and keeps the clicked node selected", async ({ page }) => {
  await openNewMap(page);
  await select(page, rootNode(page));
  await add(page, " ", "첫째");
  await select(page, rootNode(page));
  await page.keyboard.press(" ");
  await expect(nodes(page)).toHaveCount(3);
  await node(page, "첫째").click();
  await expect(nodes(page)).toHaveCount(2);
  await expect(node(page, "첫째")).toHaveAttribute("data-selected", "true");
  // Click-away onto empty canvas also removes it.
  await page.keyboard.press(" ");
  await expect(nodes(page)).toHaveCount(3);
  await page.locator(".react-flow__pane").click({ position: { x: 20, y: 20 } });
  await expect(nodes(page)).toHaveCount(2);
});

test("emptying an existing node: a leaf is deleted (one undo step), a parent and the root keep their text", async ({ page }) => {
  const title = await openNewMap(page);
  await select(page, rootNode(page));
  await add(page, " ", "부모");
  await add(page, " ", "자식");
  await expect(nodes(page)).toHaveCount(3);

  // leaf: deleted
  await page.keyboard.press("Enter");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Enter");
  await expect(nodes(page)).toHaveCount(2);
  await expect(node(page, "자식")).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(node(page, "자식")).toBeVisible();

  // node with children: text restored
  await select(page, node(page, "부모"));
  await page.keyboard.press("Enter");
  await page.keyboard.press("Backspace");
  await expect(nodeText(page)).toHaveValue("");
  await page.keyboard.press("Enter");
  await expect(node(page, "부모")).toBeVisible();
  await expect(nodes(page)).toHaveCount(3);

  // root: never deleted, text kept (blur ends the edit the same way)
  await select(page, rootNode(page));
  await page.keyboard.press("Enter");
  await page.keyboard.press("Backspace");
  await node(page, "부모").click();
  await expect(nodeText(page)).toHaveCount(0);
  await expect(rootNode(page)).toHaveText(title);
  await expect(nodes(page)).toHaveCount(3);
});

test("re-edit opens with all text selected", async ({ page }) => {
  await openNewMap(page);
  await select(page, rootNode(page));
  await add(page, " ", "원래 글");
  const sel = () => nodeText(page).evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd, el.value.length]);

  // Enter right away keeps the text.
  await page.keyboard.press("Enter");
  await expect(nodeText(page)).toHaveValue("원래 글");
  expect(await sel()).toEqual([0, 4, 4]);
  await page.keyboard.press("Enter");
  await expect(node(page, "원래 글")).toBeVisible();

  // Typing replaces it.
  await page.keyboard.press("F2");
  await page.keyboard.type("새 글");
  await page.keyboard.press("Enter");
  await expect(node(page, "새 글")).toBeVisible();
  await expect(node(page, "원래 글")).toHaveCount(0);

  // An arrow key collapses the selection: typing then appends.
  await page.keyboard.press("Enter");
  expect(await sel()).toEqual([0, 3, 3]);
  await page.keyboard.press("End");
  await page.keyboard.type("!");
  await page.keyboard.press("Enter");
  await expect(node(page, "새 글!")).toBeVisible();
});

test("Q opens AI 가지 늘리기 ready; no request until Enter", async ({ page }) => {
  await openNewMap(page);
  let calls = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().includes("/api/ai/")) calls++;
  });
  await select(page, rootNode(page));
  await page.keyboard.press("q");
  const dialog = page.getByRole("dialog", { name: "AI 가지 늘리기" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("ai-ready")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "실행" })).toBeVisible();
  await page.waitForTimeout(400);
  expect(calls).toBe(0);
  // Esc closes without spending anything.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(calls).toBe(0);
  // Enter on 취소 activates 취소, never the call.
  await page.keyboard.press("q");
  await dialog.getByRole("button", { name: "취소" }).focus();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(calls).toBe(0);

  // Ctrl+Q too; then Enter starts the call.
  await page.keyboard.press("ControlOrMeta+q");
  await expect(dialog.getByTestId("ai-ready")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(dialog.getByText("AI 아이디어 1")).toBeVisible();
  expect(calls).toBe(1);
  await dialog.getByRole("button", { name: "적용" }).click();
  await expect(nodes(page)).toHaveCount(6);
  expect(calls).toBe(1);
});

test("Q with the Korean IME on (key Process, keyCode 229) still opens the ready dialog", async ({ page }) => {
  await openNewMap(page);
  await select(page, rootNode(page));
  const keyCode = await page.evaluate(() => {
    const ev = new KeyboardEvent("keydown", { key: "Process", code: "KeyQ", keyCode: 229, bubbles: true, cancelable: true });
    (document.activeElement ?? document.body).dispatchEvent(ev);
    return ev.keyCode;
  });
  expect(keyCode).toBe(229); // the event really looks like an IME key
  await expect(page.getByRole("dialog", { name: "AI 가지 늘리기" }).getByTestId("ai-ready")).toBeVisible();
});

test("W needs children; with children it opens 정리하기 ready; 실행 button starts it", async ({ page }) => {
  await openNewMap(page);
  let calls = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().includes("/api/ai/")) calls++;
  });
  await select(page, rootNode(page));
  await page.keyboard.press("w");
  await expect(toast(page)).toHaveText("하위 가지가 있어야 해요");
  await page.keyboard.press("e");
  await expect(toast(page)).toHaveText("하위 가지가 있어야 해요");
  await add(page, " ", "가");
  await select(page, rootNode(page));
  await page.keyboard.press("w");
  const dialog = page.getByRole("dialog", { name: "AI 가지 정리하기" });
  await expect(dialog.getByTestId("ai-ready")).toBeVisible();
  expect(calls).toBe(0);
  await dialog.getByRole("button", { name: "실행" }).click();
  await expect(dialog.getByTestId("ai-ready")).toHaveCount(0);
  await expect.poll(() => calls).toBe(1);
  // Focus stayed in the dialog after 실행 disappeared: Esc still closes it.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // E / Ctrl+E open 줄이기 in its ready state: no call until 실행.
  const reduce = page.getByRole("dialog", { name: "AI 가지 줄이기" });
  await page.keyboard.press("e");
  await expect(reduce.getByTestId("ai-ready")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(reduce).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+e");
  await expect(reduce.getByTestId("ai-ready")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(reduce).toHaveCount(0);
  expect(calls).toBe(1);
});

test("toolbar click still starts the call at once (renamed labels)", async ({ page }) => {
  await openNewMap(page);
  await select(page, rootNode(page));
  await expect(page.getByRole("button", { name: "AI 가지 줄이기" })).toBeDisabled();
  await page.getByRole("button", { name: "AI 가지 늘리기" }).click();
  const dialog = page.getByRole("dialog", { name: "AI 가지 늘리기" });
  await expect(dialog.getByText("AI 아이디어 1")).toBeVisible();
  await expect(dialog.getByTestId("ai-ready")).toHaveCount(0);
});

test("C opens comments for the node with the input focused; Esc closes the panel, then clears selection", async ({ page }) => {
  await openNewMap(page);
  await select(page, rootNode(page));
  await add(page, " ", "댓글 대상");
  await page.keyboard.press("c");
  const panel = page.getByTestId("comments-panel");
  await expect(panel).toBeVisible();
  const box = panel.getByRole("textbox", { name: "댓글 쓰기" });
  await expect(box).toBeFocused();
  await expect(box).toHaveValue("");
  await expect(panel).toContainText("댓글 대상에 댓글 달기");
  // Esc in the panel closes it (focus returns to the canvas).
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(node(page, "댓글 대상")).toHaveAttribute("data-selected", "true");
  // Esc on the canvas: an open panel closes first, then the selection clears.
  await page.getByRole("button", { name: "댓글", exact: true }).click();
  await expect(panel).toBeVisible();
  // Only C focuses the comment box: the header button after an earlier C must not.
  await expect(box).toBeVisible();
  await expect(box).not.toBeFocused();
  await node(page, "댓글 대상").click();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(node(page, "댓글 대상")).toHaveAttribute("data-selected", "true");
  await page.keyboard.press("Escape");
  await expect(node(page, "댓글 대상")).toHaveAttribute("data-selected", "false");
});

test("Alt+arrows reorder siblings (level 1 stays on its side), Shift+Tab outdents, / collapses", async ({ page }) => {
  await openNewMap(page, { legacy: true }); // level 1 alternating sides: a 양쪽 펼침 map
  await select(page, rootNode(page));
  await add(page, " ", "가");
  await add(page, "Tab", "나");
  await add(page, "Tab", "다");
  // Level 1 alternates right/left: 가 (right), 나 (left), 다 (right).
  expect(await centerY(node(page, "다"))).toBeGreaterThan(await centerY(node(page, "가")));
  const leftX = (await node(page, "나").boundingBox())!.x;
  await page.keyboard.press("Alt+ArrowUp");
  await expect.poll(async () => (await centerY(node(page, "다"))) < (await centerY(node(page, "가")))).toBe(true);
  expect((await node(page, "나").boundingBox())!.x).toBe(leftX); // 나 stays on the left
  await page.keyboard.press("Alt+ArrowDown");
  await expect.poll(async () => (await centerY(node(page, "다"))) > (await centerY(node(page, "가")))).toBe(true);

  // Deeper levels: plain neighbours.
  await select(page, node(page, "가"));
  await add(page, " ", "하나");
  await add(page, "Tab", "둘");
  expect(await centerY(node(page, "둘"))).toBeGreaterThan(await centerY(node(page, "하나")));
  await page.keyboard.press("Alt+ArrowUp");
  await expect.poll(async () => (await centerY(node(page, "둘"))) < (await centerY(node(page, "하나")))).toBe(true);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await centerY(node(page, "둘"))) > (await centerY(node(page, "하나")))).toBe(true);

  // Shift+Tab: 둘 becomes a sibling of 가 (an edge from the root); on level 1 it's a no-op.
  const rootId = await rootNode(page).getAttribute("data-node-id");
  const edgeFromRoot = async (n: Locator) =>
    page.getByRole("img", { name: `Edge from ${rootId} to ${await n.getAttribute("data-node-id")}` });
  await expect(await edgeFromRoot(node(page, "둘"))).toHaveCount(0);
  await page.keyboard.press("Shift+Tab");
  await expect(await edgeFromRoot(node(page, "둘"))).toHaveCount(1);
  await page.keyboard.press("Shift+Tab");
  await expect(await edgeFromRoot(node(page, "둘"))).toHaveCount(1);
  await expect(nodes(page)).toHaveCount(6);

  // '/' collapses and expands the selected branch.
  await select(page, node(page, "가"));
  await page.keyboard.press("/");
  await expect(node(page, "하나")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "펼치기 (1개)" })).toBeVisible();
  await page.keyboard.press("/");
  await expect(node(page, "하나")).toBeVisible();
});

test("Alt+arrows on a 오른쪽 트리 map move a root child one place (±1)", async ({ page }) => {
  await openNewMap(page); // new maps are 오른쪽 트리
  await select(page, rootNode(page));
  await add(page, " ", "가");
  await add(page, "Tab", "나");
  await add(page, "Tab", "다");
  const order = async () => {
    const ys = await Promise.all(["가", "나", "다"].map((t) => centerY(node(page, t))));
    return ["가", "나", "다"].map((t, i) => [t, ys[i]] as const).sort((p, q) => p[1] - q[1]).map((p) => p[0]).join("");
  };
  await expect.poll(order).toBe("가나다");
  // 다 is selected: one step up swaps it with 나 only.
  await page.keyboard.press("Alt+ArrowUp");
  await expect.poll(order).toBe("가다나");
  await page.keyboard.press("Alt+ArrowUp");
  await expect.poll(order).toBe("다가나");
  await page.keyboard.press("Alt+ArrowDown");
  await expect.poll(order).toBe("가다나");
  // All stay right of the root.
  const r = (await rootNode(page).boundingBox())!;
  for (const t of ["가", "나", "다"]) expect((await node(page, t).boundingBox())!.x).toBeGreaterThan(r.x + r.width);
});

test("? and the toolbar button open the shortcut help", async ({ page }) => {
  await openNewMap(page);
  await select(page, rootNode(page));
  await page.keyboard.press("?");
  const help = page.getByRole("dialog", { name: "단축키" });
  await expect(help).toBeVisible();
  for (const label of ["AI 가지 늘리기", "AI 가지 정리하기", "AI 가지 줄이기", "댓글 쓰기", "형제 사이에서 위아래로 옮기기", "AI 창: 실행, 결과가 나오면 한 번 더 눌러 적용"]) {
    await expect(help.getByText(label, { exact: true })).toBeVisible();
  }
  // Keys inside the dialog never reach the editor.
  await page.keyboard.press(" ");
  await expect(nodes(page)).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(help).toHaveCount(0);
  await page.getByRole("button", { name: "단축키 도움말" }).click();
  await expect(help).toBeVisible();
  await help.getByRole("button", { name: "단축키 닫기" }).click();
  await expect(help).toHaveCount(0);
});

test("Ctrl+C/V/X/A/F stay with the browser; held keys don't repeat commands", async ({ page }) => {
  await openNewMap(page);
  await select(page, rootNode(page));
  await add(page, " ", "가");
  // Registered after the editor's own listener, so it sees whether the editor claimed the key.
  await page.evaluate(() => {
    const w = window as unknown as { __claimed: string[] };
    w.__claimed = [];
    window.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.defaultPrevented) w.__claimed.push(e.code);
    });
  });
  for (const k of ["c", "v", "x", "a", "f"]) await page.keyboard.press(`ControlOrMeta+${k}`);
  await page.keyboard.press("ControlOrMeta+z"); // sanity: undo IS claimed
  expect(await page.evaluate(() => (window as unknown as { __claimed: string[] }).__claimed)).toEqual(["KeyZ"]);

  // A held Q (repeat) does not open the AI dialog.
  await page.keyboard.press("ControlOrMeta+y");
  await select(page, node(page, "가"));
  await page.evaluate(() => {
    const ev = new KeyboardEvent("keydown", { key: "q", code: "KeyQ", repeat: true, bubbles: true, cancelable: true });
    (document.activeElement ?? document.body).dispatchEvent(ev);
  });
  await page.waitForTimeout(300);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // ...but its repeats are still claimed, so a held Shift+Tab can't move focus off the canvas.
  const prevented = await page.evaluate(() => {
    const ev = new KeyboardEvent("keydown", { key: "Tab", code: "Tab", shiftKey: true, repeat: true, bubbles: true, cancelable: true });
    (document.activeElement ?? document.body).dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  expect(prevented).toBe(true);
});

test("AI dialog: Enter goes straight through (ready → run, result → apply); Enter in flight, held or composing does nothing", async ({ page }) => {
  await openNewMap(page);
  const calls: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().includes("/api/ai/")) calls.push(r.url());
  });
  // Hold the answer so Enter can be pressed while the call is in flight.
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  await page.route("**/api/ai/**", async (route) => {
    // only the model calls; the top-bar credit chip's GET /api/ai/credit goes straight through
    if (route.request().method() === "POST") await held;
    await route.continue();
  });
  await select(page, rootNode(page));
  await page.keyboard.press("q");
  const dialog = page.getByRole("dialog", { name: "AI 가지 늘리기" });
  const run = dialog.getByRole("button", { name: "실행" });
  await expect(run).toBeFocused();

  // A composing Enter (IME) and a held Enter (repeat) never start the call; nor does Space.
  for (const init of [{ isComposing: true, keyCode: 229 }, { repeat: true }]) {
    await page.evaluate((i) => {
      const ev = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true, ...i });
      (document.activeElement ?? document.body).dispatchEvent(ev);
    }, init);
  }
  await page.keyboard.press(" ");
  await page.waitForTimeout(300);
  expect(calls).toEqual([]);
  await expect(dialog.getByTestId("ai-ready")).toBeVisible();

  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("status")).toBeVisible();
  // In flight: more Enters do nothing (no second call, nothing queued).
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  release();
  await expect(dialog.getByText("AI 아이디어 1")).toBeVisible();
  const apply = dialog.getByRole("button", { name: "적용" });
  await expect(apply).toBeFocused();
  await page.waitForTimeout(300);
  expect(calls).toHaveLength(1);
  await expect(nodes(page)).toHaveCount(1); // the in-flight Enters did not apply
  // Space on the focused 적용 does not apply either.
  await page.keyboard.press(" ");
  await page.waitForTimeout(200);
  await expect(dialog).toBeVisible();
  await expect(nodes(page)).toHaveCount(1);

  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(nodes(page)).toHaveCount(6);
  expect(calls).toHaveLength(1);
  // One apply = one undo step.
  await page.keyboard.press("ControlOrMeta+z");
  await expect(nodes(page)).toHaveCount(1);
});

test("검색 node: category preselected from the text, keys 1–5 pick, the pick reaches the request; SNS notes few results", async ({ page }) => {
  await openNewMap(page);
  await select(page, rootNode(page));
  await add(page, " ", "최신 논문 검색");
  await select(page, node(page, "최신 논문 검색"));
  await page.keyboard.press("q");
  const dialog = page.getByRole("dialog", { name: "AI 가지 늘리기" });
  const chip = (label: string) => dialog.getByRole("radio", { name: label });
  await expect(chip("논문")).toHaveAttribute("aria-checked", "true");
  await expect(chip("ALL")).toHaveAttribute("aria-checked", "false");
  await expect(dialog.getByRole("button", { name: "실행" })).toBeFocused();

  // 1–5 pick (top row and numpad); the picker keys never start a call.
  for (const [key, label] of [
    ["1", "뉴스"],
    ["3", "블로그"],
    ["5", "ALL"],
    ["Numpad2", "논문"],
    ["4", "SNS"],
  ] as const) {
    await page.keyboard.press(key);
    await expect(chip(label)).toHaveAttribute("aria-checked", "true");
  }
  await expect(dialog.getByRole("radio", { checked: true })).toHaveCount(1);

  const req = page.waitForRequest((r) => r.url().includes("/api/ai/expand"));
  await page.keyboard.press("Enter");
  expect((await req).postDataJSON()).toMatchObject({ category: "sns" });
  await expect(dialog.getByTestId("expand-idea")).toHaveCount(2);
  await expect(dialog.getByTestId("sns-few")).toHaveText("SNS 결과가 적어요");
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(nodes(page)).toHaveCount(4);

  // A clicked chip keeps Enter going through.
  await select(page, node(page, "최신 논문 검색"));
  await page.keyboard.press("q");
  await chip("뉴스").click();
  const req2 = page.waitForRequest((r) => r.url().includes("/api/ai/expand"));
  await page.keyboard.press("Enter");
  expect((await req2).postDataJSON()).toMatchObject({ category: "news" });
  // The fake's first two ideas are now existing children (dropped as repeats): 3 left.
  await expect(dialog.getByTestId("expand-idea")).toHaveCount(3);
  await expect(dialog.getByTestId("sns-few")).toHaveCount(0);
});

test("the AI route rejects an unknown search category", async ({ page }) => {
  await openNewMap(page);
  const mapId = page.url().split("/maps/")[1];
  const nodeId = await rootNode(page).getAttribute("data-node-id");
  for (const category of ["web", "논문", "ALL", 3]) {
    const res = await page.request.post("/api/ai/expand", { data: { mapId, nodeId, category } });
    expect(res.status()).toBe(400);
    expect((await res.json()).message).toBe("검색 분류가 올바르지 않아요");
  }
  const ok = await page.request.post("/api/ai/expand", { data: { mapId, nodeId, category: "all" } });
  expect(ok.status()).toBe(200);
});

test("arrows: ↑↓ stay on one level across branches, ←→ change level along the branch side; the knob folds without selecting", async ({ page }) => {
  await login(page);
  const title = unique("방향키맵");
  const res = await page.request.post("/api/maps", { data: { title, templateKey: "blank" } });
  const mapId = (await res.json()).map.id as string;
  // No layout = 양쪽 펼침: 가 and 다 grow right, 나 grows left.
  await writeMapDoc(mapId, [`- ${title}`, "  - 가", "    - 가1", "    - 가2", "  - 나", "    - 나1", "  - 다", "    - 다1"].join("\n"));
  await page.goto(`/maps/${mapId}`);
  await expect(page.getByTestId("collab-status")).toHaveAttribute("data-status", "connected", { timeout: 15_000 });
  const on = (t: string) => expect(node(page, t)).toHaveAttribute("data-selected", "true");

  await select(page, node(page, "가"));
  await page.keyboard.press("ArrowRight");
  await on("가1");
  await page.keyboard.press("ArrowDown");
  await on("가2");
  await page.keyboard.press("ArrowDown"); // cousin on the same side
  await on("다1");
  await page.keyboard.press("ArrowDown"); // then the left side
  await on("나1");
  await page.keyboard.press("ArrowDown"); // end of the level: stays
  await on("나1");
  await page.keyboard.press("ArrowRight"); // left side: → goes up
  await on("나");
  await page.keyboard.press("ArrowRight");
  await expect(rootNode(page)).toHaveAttribute("data-selected", "true");
  await page.keyboard.press("ArrowLeft");
  await on("나");

  // The fold knob shows on an unselected branch and folds it.
  await node(page, "가").getByRole("button", { name: "접기" }).click();
  await expect(node(page, "가1")).toHaveCount(0);
  await on("나");
  // → on the folded branch opens it into its first child.
  await select(page, node(page, "가"));
  await page.keyboard.press("ArrowRight");
  await on("가1");
  await expect(node(page, "가2")).toBeVisible();
});

test("조직도: the fold knob of a branch is not covered by the child below it", async ({ page }) => {
  await login(page);
  const title = unique("조직도손잡이");
  const res = await page.request.post("/api/maps", { data: { title, templateKey: "blank" } });
  const mapId = (await res.json()).map.id as string;
  await writeMapDoc(mapId, [`- ${title}`, "  - 가", "    - 가1", "      - 가11", "    - 가2"].join("\n"), { layout: "org" });
  await page.goto(`/maps/${mapId}`);
  await expect(page.getByTestId("collab-status")).toHaveAttribute("data-status", "connected", { timeout: 15_000 });
  for (const t of ["가", "가1"]) {
    const knob = node(page, t).getByRole("button", { name: "접기" });
    await expect(knob).toBeVisible();
    const b = (await knob.boundingBox())!;
    // The topmost element at the knob's centre and at its lower part is the knob itself.
    for (const dy of [0, b.height * 0.35]) {
      const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest("button")?.getAttribute("aria-label") ?? null, [b.x + b.width / 2, b.y + b.height / 2 + dy]);
      expect(hit).toBe("접기");
    }
  }
  // A click on the lower part of the text selects the node; it does not fold it (the knob overlaps only the bottom ~8px).
  const nb = (await node(page, "가").boundingBox())!;
  await page.mouse.click(nb.x + nb.width / 2, nb.y + nb.height * 0.65);
  await expect(node(page, "가")).toHaveAttribute("data-selected", "true");
  await expect(node(page, "가1")).toBeVisible();
});
