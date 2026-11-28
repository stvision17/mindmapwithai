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

// The recorder's AudioWorklet in a real browser: 1 s chunks are exactly 32 000 bytes at any context rate,
// and "flush" posts the partial last second, then { flushed: true }.
test("pcm16 worklet posts exact 1 s chunks and flushes the tail", async ({ page }) => {
  await login(page, E2E_USERS.alice);
  const result = await page.evaluate(async () => {
    const out: { rate: number; chunks: number[]; flushed: boolean }[] = [];
    for (const rate of [48_000, 44_100]) {
      const ctx = new OfflineAudioContext(1, Math.round(rate * 2.5), rate);
      await ctx.audioWorklet.addModule("/worklets/pcm16-worklet.js");
      const osc = new OscillatorNode(ctx, { frequency: 440 });
      const node = new AudioWorkletNode(ctx, "pcm16-chunker", { channelCount: 1, channelCountMode: "explicit" });
      const chunks: number[] = [];
      let flushed = false;
      node.port.onmessage = (e: MessageEvent<{ pcm?: ArrayBuffer; flushed?: boolean }>) => {
        if (e.data.pcm) chunks.push(e.data.pcm.byteLength);
        if (e.data.flushed) flushed = true;
      };
      osc.connect(node).connect(ctx.destination);
      osc.start();
      await ctx.startRendering();
      await new Promise((r) => setTimeout(r, 200));
      node.port.postMessage("flush");
      for (let i = 0; i < 50 && !flushed; i++) await new Promise((r) => setTimeout(r, 20));
      out.push({ rate, chunks, flushed });
    }
    return out;
  });
  for (const r of result) {
    expect(r.flushed).toBe(true);
    expect(r.chunks.slice(0, 2)).toEqual([32_000, 32_000]);
    expect(r.chunks).toHaveLength(3);
    expect(r.chunks[2]).toBeGreaterThan(15_000); // ~0.5 s tail (rendering quantum rounding), padded by the recorder
    expect(r.chunks[2]).toBeLessThan(32_000);
  }
});
