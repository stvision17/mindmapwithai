import { describe, expect, it } from "vitest";
import { meetingsEnabled } from "@/server/meetings/flag";

describe("meetingsEnabled", () => {
  it("is off by default (production ships meetings dark)", () => {
    expect(meetingsEnabled({})).toBe(false);
  });
  it("is on with MEETINGS_ENABLED=1 or STT_FAKE=1", () => {
    expect(meetingsEnabled({ MEETINGS_ENABLED: "1" })).toBe(true);
    expect(meetingsEnabled({ STT_FAKE: "1" })).toBe(true);
    expect(meetingsEnabled({ MEETINGS_ENABLED: "true" })).toBe(false);
  });
});
