import { describe, expect, it } from "vitest";
import path from "node:path";
import { isUploadName, sniffImage, uploadPath, uploadRoot } from "@/server/uploads/images";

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
