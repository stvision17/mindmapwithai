import { describe, expect, it } from "vitest";
import { downsampleToPcm16 } from "@/lib/meetings/pcm";

describe("downsampleToPcm16", () => {
  it("downsample 48k→16k keeps length ratio and clamps", () => {
    const input = new Float32Array(48_000);
    for (let i = 0; i < input.length; i++) input[i] = Math.sin((2 * Math.PI * 440 * i) / 48_000) * 0.5;
    input[0] = 2; // over full scale
    input[3] = -2;
    const out = downsampleToPcm16(input, 48_000);
    expect(out).toBeInstanceOf(Int16Array);
    expect(out.length).toBe(16_000); // exactly 32 000 bytes for one second
    expect(out[0]).toBe(32767);
    expect(out[1]).toBe(-32768);
    for (const v of out) expect(v).toBeGreaterThanOrEqual(-32768);
    // a sample on the 1:3 grid maps straight through
    const v = input[300];
    expect(out[100]).toBe(Math.round(v < 0 ? v * 32768 : v * 32767));
  });

  it("one second at 44.1 kHz becomes exactly 16 000 samples, interpolated", () => {
    const input = new Float32Array(44_100).map((_, i) => i / 44_100);
    const out = downsampleToPcm16(input, 44_100);
    expect(out.length).toBe(16_000);
    for (let i = 1; i < out.length; i++) expect(out[i]).toBeGreaterThanOrEqual(out[i - 1]);
    // halfway sample: linear between neighbours
    const pos = (8000 * 44_100) / 16_000;
    expect(out[8000]).toBe(Math.round((pos / 44_100) * 32767));
  });

  it("16 kHz input is only converted", () => {
    const out = downsampleToPcm16(new Float32Array([0, 0.5, -0.5, 1, -1]), 16_000);
    expect(Array.from(out)).toEqual([0, Math.round(0.5 * 32767), -16384, 32767, -32768]);
  });
});

describe("pcm16 worklet", () => {
  it("carries the same downsample function as pcm.ts", async () => {
    const fs = await import("node:fs/promises");
    const src = await fs.readFile("public/worklets/pcm16-worklet.js", "utf8");
    const body = src.slice(src.indexOf("const TARGET_RATE"), src.indexOf("class Pcm16Chunker"));
    const inline = new Function(`${body}; return downsampleToPcm16;`)() as typeof downsampleToPcm16;
    const input = new Float32Array(48_000).map((_, i) => Math.sin(i / 7) * 1.3);
    expect(Array.from(inline(input, 48_000))).toEqual(Array.from(downsampleToPcm16(input, 48_000)));
    const odd = input.subarray(0, 44_100);
    expect(Array.from(inline(odd, 44_100))).toEqual(Array.from(downsampleToPcm16(odd, 44_100)));
  });
});
