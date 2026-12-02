import { describe, expect, it } from "vitest";
import { visibleModelFeatures } from "@/lib/meetings/ai-features";
import { DEFAULT_MODELS } from "@/server/ai/branch";

describe("visibleModelFeatures (M-2)", () => {
  it("hides the meeting model rows while meetings are off", () => {
    const f = visibleModelFeatures(DEFAULT_MODELS, false);
    expect(f).not.toContain("meeting_interim");
    expect(f).not.toContain("meeting_final");
    expect(f).not.toContain("meeting_terms");
    expect(f).not.toContain("meeting_complete");
    expect(f).toContain("expand");
    expect(f).toContain("search");
  });
  it("shows every feature, in order, while meetings are on", () => {
    expect(visibleModelFeatures(DEFAULT_MODELS, true)).toEqual(Object.keys(DEFAULT_MODELS));
  });
});
