import { describe, expect, it } from "vitest";
import { GET, PUT } from "@/app/api/meetings/[id]/upload/route";
import { POST } from "@/app/api/meetings/[id]/upload/complete/route";

const ctx = { params: Promise.resolve({ id: "m1" }) };

describe("upload routes ship dark", () => {
  it("answer 404 while meetings are off, before looking at the session", async () => {
    const saved = { fake: process.env.STT_FAKE, on: process.env.MEETINGS_ENABLED };
    delete process.env.STT_FAKE;
    delete process.env.MEETINGS_ENABLED;
    try {
      const url = "http://localhost/api/meetings/m1/upload";
      for (const r of [
        await GET(new Request(url), ctx),
        await PUT(new Request(`${url}?index=0&total=1&name=a.mp3`, { method: "PUT", body: "x" }), ctx),
        await POST(new Request(`${url}/complete`, { method: "POST" }), ctx),
      ]) {
        expect(r.status).toBe(404);
      }
    } finally {
      if (saved.fake !== undefined) process.env.STT_FAKE = saved.fake;
      if (saved.on !== undefined) process.env.MEETINGS_ENABLED = saved.on;
    }
  });
});
