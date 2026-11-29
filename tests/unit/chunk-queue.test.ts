import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it } from "vitest";
import { openChunkQueue } from "@/lib/meetings/chunk-queue";

const pcm = (fill: number) => new Uint8Array(32_000).fill(fill).buffer;

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

describe("chunk queue (IndexedDB meeting-chunks)", () => {
  it("pending returns ascending and excludes acked", async () => {
    const q = await openChunkQueue();
    for (const s of [3, 0, 2, 1, 10]) await q.put("m1", s, pcm(s));
    await q.ack("m1", 2);
    const p = await q.pending("m1");
    expect(p.map((c) => c.seq)).toEqual([0, 1, 3, 10]);
    expect(new Uint8Array(p[2].pcm)[0]).toBe(3);
    expect(p[2].pcm.byteLength).toBe(32_000);
  });

  it("resends unacked chunks in order after reload", async () => {
    const a = await openChunkQueue();
    for (const s of [5, 4, 6]) await a.put("m1", s, pcm(s));
    await a.ack("m1", 4);
    a.close?.();
    const b = await openChunkQueue(); // new instance, same database
    expect((await b.pending("m1")).map((c) => c.seq)).toEqual([5, 6]);
    expect(new Uint8Array((await b.get("m1", 6))!)[0]).toBe(6);
  });

  it("meetingsWithPending lists only meetings with chunks", async () => {
    const q = await openChunkQueue();
    await q.put("m1", 0, pcm(1));
    await q.put("m2", 0, pcm(1));
    await q.put("m2", 1, pcm(1));
    await q.put("m3", 0, pcm(1));
    await q.ack("m1", 0);
    await q.clear("m3");
    expect((await q.meetingsWithPending()).sort()).toEqual(["m2"]);
    expect(await q.pending("m3")).toEqual([]);
    // ids that sort next to each other do not leak into each other's range
    await q.put("m", 7, pcm(1));
    expect((await q.pending("m")).map((c) => c.seq)).toEqual([7]);
    expect((await q.pending("m2")).map((c) => c.seq)).toEqual([0, 1]);
  });

  it("add never overwrites an existing chunk (another tab's)", async () => {
    const a = await openChunkQueue();
    const b = await openChunkQueue();
    expect(await a.add("m1", 3, pcm(1))).toBe(true);
    expect(await b.add("m1", 3, pcm(2))).toBe(false);
    expect(new Uint8Array((await a.get("m1", 3))!)[0]).toBe(1);
    expect(await a.maxSeq("m1")).toBe(3);
    expect(await a.maxSeq("m9")).toBe(-1);
  });

  it("reopens after another connection upgrades the database (versionchange)", async () => {
    const q = await openChunkQueue();
    await q.put("m1", 0, pcm(1));
    await new Promise<void>((resolve, reject) => {
      const r = indexedDB.open("meeting-chunks", 2);
      r.onupgradeneeded = () => {};
      r.onsuccess = () => (r.result.close(), resolve());
      r.onerror = () => reject(r.error);
      r.onblocked = () => reject(new Error("blocked: the queue did not close on versionchange"));
    });
    await q.put("m1", 1, pcm(1));
    expect((await q.pending("m1")).map((c) => c.seq)).toEqual([0, 1]);
  });
});
