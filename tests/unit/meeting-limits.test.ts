import { describe, expect, it } from "vitest";
import { formatBytes, formatMinutes, tooLargeMessage, tooLongMessage, uploadLimitHint } from "@/lib/meetings/limits";

describe("upload limit messages follow the settings", () => {
  it("formats minutes and bytes", () => {
    expect(formatMinutes(180)).toBe("3시간");
    expect(formatMinutes(90)).toBe("1시간 30분");
    expect(formatMinutes(45)).toBe("45분");
    expect(formatBytes(1024 ** 3)).toBe("1GB");
    expect(formatBytes(1.5 * 1024 ** 3)).toBe("1.5GB");
    expect(formatBytes(4 * 1024 ** 3)).toBe("4GB");
    expect(formatBytes(500 * 1024 ** 2)).toBe("500MB");
  });

  it("defaults still read 3시간 / 1GB; other settings change the text", () => {
    expect(tooLongMessage(180)).toBe("3시간이 넘는 파일은 올릴 수 없어요");
    expect(tooLongMessage(1)).toBe("1분이 넘는 파일은 올릴 수 없어요");
    expect(tooLargeMessage(1024 ** 3)).toBe("파일이 너무 커요 (최대 1GB)");
    expect(tooLargeMessage(1024 ** 2)).toBe("파일이 너무 커요 (최대 1MB)");
    expect(uploadLimitHint(180, 1024 ** 3)).toBe("3시간, 1GB까지");
    expect(uploadLimitHint(600, 2 * 1024 ** 3)).toBe("10시간, 2GB까지");
  });
});
