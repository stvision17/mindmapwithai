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
});
