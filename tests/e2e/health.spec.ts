import { test, expect } from "@playwright/test";

test("GET /api/health returns { ok: true, stt } (fake STT in e2e)", async ({ request }) => {
  const res = await request.get("/api/health");
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ ok: true, stt: true });
});
