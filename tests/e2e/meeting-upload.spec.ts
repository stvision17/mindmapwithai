import { execFileSync } from "node:child_process";
import { expect, test, type Page } from "@playwright/test";
import { E2E_USERS } from "./seed";

async function login(page: Page, u: { username: string; password: string }) {
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  await page.getByLabel("아이디").fill(u.username);
  await page.getByLabel("비밀번호").fill(u.password);
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.getByTestId("whoami")).toBeVisible();
}

/** The server converts with FFMPEG_PATH or `ffmpeg` on PATH; without it this spec cannot run. */
function ffmpegRuns(): boolean {
  try {
    execFileSync(process.env.FFMPEG_PATH || "ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** PCM16 mono WAV, `sec` seconds of a 440 Hz tone at 48 kHz (5.76 MB per minute: more than one 5 MB part). */
function wav(sec: number): Buffer {
  const rate = 48_000;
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

// Real Next route handlers behind the proxy: a part just under 5 MB + 64 KB is streamed to disk intact
// (the proxy buffers up to 10 MB), resume lists it, and complete converts the file and queues the meeting.
test("recording upload: parts over HTTP, resume, complete", async ({ page }) => {
  test.skip(test.info().project.name !== "desktop", "one project is enough");
  const ffmpeg = ffmpegRuns();
  if (!ffmpeg) console.warn("[meeting-upload.e2e] no runnable ffmpeg (FFMPEG_PATH or PATH): SKIPPED");
  test.skip(!ffmpeg, "ffmpeg not available");
  await login(page, E2E_USERS.alice);
  const proj = await (await page.request.post("/api/projects", { data: { name: `업로드${Date.now()}` } })).json();
  const projectId = (proj.project ?? proj).id as string;
  const created = await page.request.post("/api/meetings", {
    data: { projectId, title: "업로드 회의", source: "upload", attendees: [{ name: "김" }] },
  });
  expect(created.status()).toBe(201);
  const id = (await created.json()).meeting.id as string;
  const base = `/api/meetings/${id}/upload`;

  const file = wav(60); // 5.76 MB → 2 parts of 5 MiB
  const cut = 5 * 1024 * 1024;
  const parts = [file.subarray(0, cut), file.subarray(cut)];
  const ident = `total=2&name=${encodeURIComponent("회의.wav")}&size=${file.length}&lastModified=1700000000000`;
  const q = (i: number) => `${base}?index=${i}&${ident}`;
  const list = `${base}?${ident}`;

  const wrong = await page.request.put(`${base}?index=0&total=1&name=a.exe&size=1&lastModified=1`, { data: Buffer.from("x"), headers: { "content-type": "application/octet-stream" } });
  expect(wrong.status()).toBe(400);

  const noIndex = await page.request.put(`${base}?${ident}`, { data: parts[1], headers: { "content-type": "application/octet-stream" } });
  expect(noIndex.status()).toBe(400);

  const p1 = await page.request.put(q(1), { data: parts[1], headers: { "content-type": "application/octet-stream" } });
  expect(p1.status()).toBe(200);
  expect((await (await page.request.get(list)).json()).received).toEqual([1]);
  const p0 = await page.request.put(q(0), { data: parts[0], headers: { "content-type": "application/octet-stream" } });
  expect(p0.status()).toBe(200);
  expect((await (await page.request.get(list)).json()).received).toEqual([0, 1]);

  const done = await page.request.post(`${base}/complete`);
  expect(done.status()).toBe(200);
  expect((await done.json()).durationMs).toBeGreaterThan(59_000);
  // queued, then the final-pass queue (STT_FAKE: the job finishes at once) takes it to done
  await expect
    .poll(async () => {
      const detail = await (await page.request.get(`/api/meetings/${id}`)).json();
      return (detail.meeting ?? detail).status;
    }, { timeout: 20_000 })
    .toBe("done");
});
