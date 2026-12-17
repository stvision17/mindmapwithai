import { describe, expect, it } from "vitest";
import path from "node:path";
import { isUploadName, saveImage, sniffImage, uploadPath, uploadRoot } from "@/server/uploads/images";

const bytes = (...b: number[]) => new Uint8Array([...b, ...new Array(16).fill(0)]);

describe("upload image checks", () => {
  it("recognises png, jpeg, gif and webp by their magic bytes", () => {
    expect(sniffImage(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))?.ext).toBe("png");
    expect(sniffImage(bytes(0xff, 0xd8, 0xff, 0xe0))?.ext).toBe("jpg");
    expect(sniffImage(new TextEncoder().encode("GIF89a......"))?.ext).toBe("gif");
    expect(sniffImage(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))?.ext).toBe("webp");
  });

  it("rejects everything else, whatever it claims to be", () => {
    expect(sniffImage(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>"))).toBeNull();
    expect(sniffImage(new TextEncoder().encode("<html><script>alert(1)</script>"))).toBeNull();
    expect(sniffImage(new TextEncoder().encode("RIFF\0\0\0\0WAVEfmt "))).toBeNull();
    expect(sniffImage(new Uint8Array([0x89, 0x50]))).toBeNull();
    expect(sniffImage(new Uint8Array())).toBeNull();
  });

  it("only serves generated names inside the map's folder", () => {
    expect(isUploadName("0123456789abcdef0123456789abcdef.png")).toBe(true);
    expect(isUploadName("../../etc/passwd")).toBe(false);
    expect(isUploadName("0123456789abcdef0123456789abcdef.svg")).toBe(false);
    expect(uploadPath("../x", "0123456789abcdef0123456789abcdef.png")).toBeNull();
    expect(uploadPath("map-1", "a.png")).toBeNull();
    expect(uploadPath("map-1", "0123456789abcdef0123456789abcdef.webp")).toBe(
      path.join(uploadRoot(), "map-1", "0123456789abcdef0123456789abcdef.webp"),
    );
  });
});

describe("per-map image space", () => {
  it("refuses an image that would push the map's folder past its cap", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const os = await import("node:os");
    const dir = await mkdtemp(path.join(os.tmpdir(), "uploads-cap-"));
    const prev = process.env.UPLOAD_DIR;
    process.env.UPLOAD_DIR = dir;
    try {
      const png = { ext: "png" as const, mime: "image/png" };
      await saveImage("capmap", new Uint8Array(600), png, 1000);
      await expect(saveImage("capmap", new Uint8Array(600), png, 1000)).rejects.toMatchObject({ code: "TOO_LARGE" });
      await expect(saveImage("othermap", new Uint8Array(600), png, 1000)).resolves.toMatch(/^\/api\/uploads\/othermap\//);
      // a disk below its reserve refuses every map, however many maps there are
      await expect(saveImage("thirdmap", new Uint8Array(10), png, 1000, Number.MAX_SAFE_INTEGER)).rejects.toMatchObject({ code: "TOO_LARGE" });
    } finally {
      process.env.UPLOAD_DIR = prev;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
