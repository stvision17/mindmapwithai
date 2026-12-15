import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { localOpen, localPut, localRemove, newRef } from "@/server/storage/local";

let dir: string;
const saved = process.env.FILE_DIR;
beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "files-"));
  process.env.FILE_DIR = dir;
});
afterAll(async () => {
  if (saved === undefined) delete process.env.FILE_DIR;
  else process.env.FILE_DIR = saved;
  await fs.rm(dir, { recursive: true, force: true });
});

const read = async (s: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(s).arrayBuffer());

describe("our storage (local driver)", () => {
  it("writes and reads back the same bytes under <project>/<32 hex>", async () => {
    const ref = newRef("proj-1");
    expect(ref).toMatch(/^proj-1\/[a-f0-9]{32}$/);
    await localPut(ref, new Uint8Array([1, 2, 3]));
    const s = await localOpen(ref);
    expect(s).not.toBeNull();
    expect([...(await read(s!))]).toEqual([1, 2, 3]);
  });

  it("refuses refs that could leave the folder", async () => {
    for (const bad of ["../x", "a/../../b", "C:/x", "/etc/passwd", "p/abc", "p/" + "g".repeat(32), "p\\" + "a".repeat(32)]) {
      await expect(localPut(bad, new Uint8Array([1]))).rejects.toThrow();
      await expect(localOpen(bad)).rejects.toThrow();
      await expect(localRemove(bad)).rejects.toThrow();
    }
  });

  it("a missing file opens as null and removes quietly, twice", async () => {
    const ref = newRef("p");
    expect(await localOpen(ref)).toBeNull();
    await localRemove(ref);
    await localRemove(ref);
  });
});
