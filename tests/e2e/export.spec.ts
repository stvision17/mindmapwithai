import { readFileSync, writeFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import JSZip from "jszip";
import { E2E_USERS, writeMapDoc } from "./seed";
import { TEMPLATES } from "@/lib/mindmap/templates";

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

test("png draws the whole map, including nodes that are offscreen when exporting", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  await openMap(page, await createMap(page, unique("전체 이미지 "))); // brainstorm template: 14 nodes in 4 levels

  type Rect = { x: number; y: number; w: number; h: number };
  // Layout rectangles (flow coordinates) of every node, read from the node wrappers.
  const rects = await page.evaluate(() => {
    const out: { text: string; x: number; y: number; w: number; h: number }[] = [];
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(".react-flow__node"))) {
      const m = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(el.style.transform);
      if (!m) continue;
      out.push({ text: el.innerText.trim(), x: parseFloat(m[1]), y: parseFloat(m[2]), w: el.offsetWidth, h: el.offsetHeight });
    }
    return out;
  });
  expect(rects.length).toBeGreaterThanOrEqual(14);
  const x0 = Math.min(...rects.map((r) => r.x));
  const y0 = Math.min(...rects.map((r) => r.y));
  const bw = Math.max(...rects.map((r) => r.x + r.w)) - x0;
  const bh = Math.max(...rects.map((r) => r.y + r.h)) - y0;
  const target = rects.reduce((a, b) => (b.x > a.x ? b : a)); // the rightmost node (largest x), i.e. the one farthest from the root horizontally
  const targetFlow: Rect = { x: target.x, y: target.y, w: target.w, h: target.h };

  // Zoom in on the root until the target node is completely outside the viewport.
  const root = page.locator('[data-testid="mind-node"][data-root="true"]');
  const rb = (await root.boundingBox())!;
  await page.mouse.move(rb.x + rb.width / 2, rb.y + rb.height / 2);
  const isOffscreen = () =>
    page.evaluate((t) => {
      const el = Array.from(document.querySelectorAll<HTMLElement>(".react-flow__node")).find((n) => n.innerText.trim() === t);
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.left >= window.innerWidth || r.right <= 0 || r.top >= window.innerHeight || r.bottom <= 0;
    }, target.text);
  const viewportTransform = () => page.evaluate(() => document.querySelector<HTMLElement>(".react-flow__viewport")?.style.transform ?? "");
  for (let i = 0; i < 30 && !(await isOffscreen()); i++) {
    const before = await viewportTransform();
    await page.mouse.wheel(0, -300);
    await expect.poll(viewportTransform, { message: "wheel zoom is applied" }).not.toBe(before);
  }
  expect(await isOffscreen(), "target node is fully outside the viewport before exporting").toBe(true);

  const { data } = await download(page, "png");
  expect(data.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  const ratio = width / (bw + 96);
  expect(Math.abs(width - (bw + 96) * 2)).toBeLessThanOrEqual(8);
  expect(Math.abs(height - (bh + 96) * 2)).toBeLessThanOrEqual(8);

  const px = await page.evaluate(
    async ({ b64, t, x0, y0, ratio }) => {
      const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
      const c = document.createElement("canvas");
      c.width = bmp.width;
      c.height = bmp.height;
      const ctx = c.getContext("2d")!;
      ctx.drawImage(bmp, 0, 0);
      const corner = Array.from(ctx.getImageData(3, 3, 1, 1).data);
      // same mapping as the export: (flow - boundsOrigin + 48px padding) * ratio
      const ix = Math.round((t.x - x0 + 48) * ratio);
      const iy = Math.round((t.y - y0 + 48) * ratio);
      const iw = Math.max(1, Math.round(t.w * ratio));
      const ih = Math.max(1, Math.round(t.h * ratio));
      // getImageData returns transparent black outside the image, so check the rect is inside first
      const inside = ix >= 0 && iy >= 0 && ix + iw <= bmp.width && iy + ih <= bmp.height;
      const area = ctx.getImageData(ix, iy, iw, ih).data;
      let opaque = true;
      for (let i = 3; i < area.length; i += 4) if (area[i] !== 255) opaque = false;
      let maxDiff = 0;
      let differing = 0;
      for (let i = 0; i < area.length; i += 4) {
        const d = Math.max(Math.abs(area[i] - corner[0]), Math.abs(area[i + 1] - corner[1]), Math.abs(area[i + 2] - corner[2]));
        if (d > 12) differing++;
        maxDiff = Math.max(maxDiff, d);
      }
      let el: Element | null = document.querySelector(".mind-canvas");
      let bg = "";
      for (; el; el = el.parentElement) {
        bg = getComputedStyle(el).backgroundColor;
        if (bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") break;
      }
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, 1, 1);
      return { corner, want: Array.from(ctx.getImageData(0, 0, 1, 1).data), inside, opaque, maxDiff, share: differing / (area.length / 4) };
    },
    { b64: data.toString("base64"), t: targetFlow, x0, y0, ratio },
  );
  // opaque theme background in the corner
  expect(px.corner[3]).toBe(255);
  expect(px.corner).toEqual(px.want);
  expect(px.inside, "sampled node rectangle lies inside the image").toBe(true);
  expect(px.opaque, "sampled pixels are opaque").toBe(true);
  // the offscreen node was really drawn: its rectangle differs from the background
  expect(px.maxDiff).toBeGreaterThan(40);
  expect(px.share).toBeGreaterThan(0.1);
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

test("pdf download is a one-file vector PDF; non-members get 404", async ({ page, browser }) => {
  await login(page, E2E_USERS.alice);
  const title = unique("PDF 맵 ");
  const mapId = await createMap(page, title);
  await openMap(page, mapId);
  await page.getByTestId("export-menu").click();
  await expect(page.getByTestId("export-pdf")).toContainText("크게 확대해도 선명");
  const [dl] = await Promise.all([page.waitForEvent("download"), page.getByTestId("export-pdf").click()]);
  const name = dl.suggestedFilename();
  const data = readFileSync(await dl.path());
  expect(name).toBe(`${title}.pdf`);
  expect(data.subarray(0, 5).toString()).toBe("%PDF-");
  expect(data.length).toBeGreaterThan(10 * 1024);
  if (process.env.EXPORT_SAMPLE_DIR) writeFileSync(`${process.env.EXPORT_SAMPLE_DIR}/sample.pdf`, data);

  const ctx = await browser.newContext();
  const bob = await ctx.newPage();
  try {
    await login(bob, E2E_USERS.bob);
    expect((await bob.request.get(`/api/maps/${mapId}/export?format=pdf`)).status()).toBe(404);
  } finally {
    await ctx.close();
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
    const pdf = await bob.request.get(`/api/maps/${mapId}/export?format=pdf`);
    expect(pdf.status()).toBe(200);
    expect(pdf.headers()["content-type"]).toBe("application/pdf");
    expect(pdf.headers()["content-disposition"]).toContain(`filename*=UTF-8''${encodeURIComponent(title)}.pdf`);
    expect((await pdf.body()).subarray(0, 5).toString()).toBe("%PDF-");
    expect((await bob.request.get(`/api/maps/${mapId}/export?format=exe`)).status()).toBe(400);
  } finally {
    await ctx.close();
  }
  // not signed in
  const anon = await browser.newContext();
  expect((await anon.request.get(`/api/maps/${mapId}/export?format=md`)).status()).toBe(401);
  await anon.close();
});

test("png of an 업무 흐름 map is valid and its frame covers every node", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const mapId = await createMap(page, unique("흐름 이미지 "));
  await writeMapDoc(mapId, TEMPLATES.brainstorm.outline, { layout: "flow" });
  await openMap(page, mapId);
  await expect(page.locator('[data-testid="mind-node"]')).toHaveCount(14);
  const rects = await page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>(".react-flow__node")).flatMap((el) => {
      const m = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(el.style.transform);
      return m ? [{ x: parseFloat(m[1]), y: parseFloat(m[2]), w: el.offsetWidth, h: el.offsetHeight }] : [];
    }),
  );
  expect(rects).toHaveLength(14);
  const bw = Math.max(...rects.map((r) => r.x + r.w)) - Math.min(...rects.map((r) => r.x));
  const bh = Math.max(...rects.map((r) => r.y + r.h)) - Math.min(...rects.map((r) => r.y));
  // A flow map is taller than wide: items go down, steps go right.
  expect(bh).toBeGreaterThan(bw * 0.5);
  const { data } = await download(page, "png");
  expect(data.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect(Math.abs(data.readUInt32BE(16) - (bw + 96) * 2)).toBeLessThanOrEqual(8);
  expect(Math.abs(data.readUInt32BE(20) - (bh + 96) * 2)).toBeLessThanOrEqual(8);
});
