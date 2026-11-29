import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeSttClient, type SttClient } from "@/server/meetings/stt-client";
import { GET } from "@/app/api/health/route";
import { resetSttHealthCache } from "@/server/meetings/stt-health";

const saved = { fake: process.env.STT_FAKE, on: process.env.MEETINGS_ENABLED };

function runtimeWith(stt: SttClient | null) {
  globalThis.__mindmapRuntime = { events: new EventEmitter(), collab: null, db: null, stt } as never;
  resetSttHealthCache();
}

afterEach(() => {
  if (saved.fake === undefined) delete process.env.STT_FAKE;
  else process.env.STT_FAKE = saved.fake;
  if (saved.on === undefined) delete process.env.MEETINGS_ENABLED;
  else process.env.MEETINGS_ENABLED = saved.on;
});

describe("GET /api/health", () => {
  it("reports stt: true / false from the STT service while meetings are on; ok stays true", async () => {
    process.env.MEETINGS_ENABLED = "1";
    runtimeWith(createFakeSttClient());
    expect(await (await GET()).json()).toEqual({ ok: true, stt: true });
    runtimeWith(createFakeSttClient({ healthy: false }));
    expect(await (await GET()).json()).toEqual({ ok: true, stt: false });
    runtimeWith(null);
    expect(await (await GET()).json()).toEqual({ ok: true, stt: false });
  });

  it("does not probe the STT service while meetings are off, and caches the answer for a few seconds", async () => {
    delete process.env.MEETINGS_ENABLED;
    delete process.env.STT_FAKE;
    let calls = 0;
    const counting: SttClient = { ...createFakeSttClient(), health: async () => (++calls, true) };
    runtimeWith(counting);
    expect(await (await GET()).json()).toEqual({ ok: true, stt: false });
    expect(calls).toBe(0);
    process.env.MEETINGS_ENABLED = "1";
    await GET();
    await GET();
    expect(calls).toBe(1);
  });
});
