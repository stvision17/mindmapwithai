import { readFileSync, writeFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import JSZip from "jszip";
import { E2E_USERS } from "./seed";

type Cred = { username: string; password: string };
const unique = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function login(page: Page, u: Cred) {
  await page.goto("/login");
  await page.getByLabel("아이디").fill(u.username);
  await page.getByLabel("비밀번호").fill(u.password);
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.getByTestId("whoami")).toBeVisible();
}

async function createMap(page: Page, title: string): Promise<string> {
  const p = await page.request.post("/api/projects", { data: { name: unique("팀") } });
  expect(p.status()).toBe(201);
  const res = await page.request.post("/api/maps", {
    data: { projectId: (await p.json()).project.id, title, templateKey: "brainstorm" },
  });
  expect(res.status()).toBe(201);
  return (await res.json()).map.id as string;
}

async function openMap(page: Page, mapId: string) {
  await page.goto(`/maps/${mapId}`);
  await expect(page.getByTestId("collab-status")).toHaveAttribute("data-status", "connected", { timeout: 15_000 });
  await expect(page.locator('[data-testid="mind-node"][data-root="true"]')).toBeVisible();
}

async function download(page: Page, kind: string) {
  await page.getByTestId("export-menu").click();
  const [dl] = await Promise.all([page.waitForEvent("download"), page.getByTestId(`export-${kind}`).click()]);
  const path = await dl.path();
  return { name: dl.suggestedFilename(), data: readFileSync(path) };
}

test("markdown download starts with # title and contains all node texts", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const title = unique("내보내기 맵 ");
  await openMap(page, await createMap(page, title));
  const { name, data } = await download(page, "md");
  expect(name).toBe(`${title}.md`);
  const md = data.toString("utf8");
  expect(md.startsWith(`# ${title}\n\n- `)).toBe(true);
  for (const t of ["브레인스토밍 주제", "아이디어 1", "엉뚱한 아이디어", "담당자와 기한"]) expect(md).toContain(t);
});

test("png download is a valid PNG larger than 10KB", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const title = unique("이미지 맵 ");
  await openMap(page, await createMap(page, title));
  const { name, data } = await download(page, "png");
  expect(name).toBe(`${title}.png`);
  expect(data.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect(data.length).toBeGreaterThan(10 * 1024);
  // optional: keep a sample for manual review (EXPORT_SAMPLE_DIR=… npm run e2e)
  if (process.env.EXPORT_SAMPLE_DIR) writeFileSync(`${process.env.EXPORT_SAMPLE_DIR}/sample.png`, data);
});

test("word, powerpoint and hwpx downloads are valid zips", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const title = unique("문서 맵 ");
  await openMap(page, await createMap(page, title));
  const expected = { docx: "word/document.xml", pptx: "ppt/slides/slide1.xml", hwpx: "Contents/section0.xml" } as const;
  for (const kind of ["docx", "pptx", "hwpx"] as const) {
    const { name, data } = await download(page, kind);
    expect(name).toBe(`${title}.${kind}`);
    expect(data.length).toBeGreaterThan(1000);
    const zip = await JSZip.loadAsync(data);
    expect(zip.file(expected[kind])).toBeTruthy();
    const xml = await zip.file(expected[kind])!.async("string");
    expect(xml).toMatch(/브레인스토밍 주제|내보내기|문서 맵/);
  }
});

test("viewer can export and the API sets an RFC 5987 filename", async ({ page, browser }) => {
  await login(page, E2E_USERS.alice);
  const title = unique("보기 맵 ");
  const mapId = await createMap(page, title);
  const inv = await page.request.post("/api/invites/map", { data: { mapId, username: E2E_USERS.bob.username, role: "viewer" } });
  expect(inv.ok()).toBeTruthy();

  const ctx = await browser.newContext();
  const bob = await ctx.newPage();
  try {
    await login(bob, E2E_USERS.bob);
    await openMap(bob, mapId);
    await expect(bob.getByText("보기 전용", { exact: true })).toBeVisible();
    const { name, data } = await download(bob, "docx");
    expect(name).toBe(`${title}.docx`);
    expect((await JSZip.loadAsync(data)).file("word/document.xml")).toBeTruthy();

    const res = await bob.request.get(`/api/maps/${mapId}/export?format=hwpx`);
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toBe("application/hwp+zip");
    expect(res.headers()["content-disposition"]).toContain(`filename*=UTF-8''${encodeURIComponent(title)}.hwpx`);
    expect((await bob.request.get(`/api/maps/${mapId}/export?format=pdf`)).status()).toBe(400);
  } finally {
    await ctx.close();
  }
  // not signed in
  const anon = await browser.newContext();
  expect((await anon.request.get(`/api/maps/${mapId}/export?format=md`)).status()).toBe(401);
  await anon.close();
});
