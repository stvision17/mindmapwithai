import { describe, expect, it } from "vitest";
import { UploadError, uploadRecording } from "@/lib/meetings/uploader";

type Call = { url: string; method: string; size: number | null };

function fakeServer(opts: { received?: number[]; failPut?: (n: number, idx: number) => Response | "net" | null } = {}) {
  const calls: Call[] = [];
  let puts = 0;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body as Blob | undefined;
    calls.push({ url, method, size: body ? body.size : null });
    if (method === "GET") return Response.json({ received: opts.received ?? [] });
    if (method === "POST") return Response.json({ durationMs: 4200 });
    const idx = Number(new URL(url, "http://x").searchParams.get("index"));
    const f = opts.failPut?.(puts++, idx);
    if (f === "net") throw new TypeError("network");
    return f ?? Response.json({ ok: true });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}
const file = (n: number) => new File([new Uint8Array(n)], "회의.m4a");
const noSleep = async () => {};
const param = (url: string, k: string) => new URL(url, "http://x").searchParams.get(k);

describe("uploadRecording", () => {
  it("sends the parts in order, then completes, reporting progress", async () => {
    const s = fakeServer();
    const prog: number[] = [];
    const r = await uploadRecording("m1", file(25), {
      fetchImpl: s.fetchImpl, partBytes: 10, sleep: noSleep, onProgress: (p) => prog.push(p.sentBytes),
    });
    expect(r.durationMs).toBe(4200);
    const puts = s.calls.filter((c) => c.method === "PUT");
    expect(puts.map((c) => c.size)).toEqual([10, 10, 5]);
    expect(puts.map((c) => param(c.url, "index"))).toEqual(["0", "1", "2"]);
    expect(param(puts[0].url, "total")).toBe("3");
    expect(param(puts[0].url, "name")).toBe("회의.m4a");
    expect(prog).toEqual([10, 20, 25]);
    // every request carries the file identity, so the server never mixes parts of two files
    for (const c of s.calls.filter((c) => c.method !== "POST")) {
      expect(param(c.url, "size")).toBe("25");
      expect(param(c.url, "lastModified")).not.toBeNull();
      expect(param(c.url, "name")).toBe("회의.m4a");
      expect(param(c.url, "total")).toBe("3");
    }
    expect(s.calls.at(-1)).toMatchObject({ method: "POST" });
    expect(s.calls.at(-1)!.url).toContain("/upload/complete");
  });

  it("resumes: parts the server already has are not sent again", async () => {
    const s = fakeServer({ received: [0, 1] });
    await uploadRecording("m1", file(25), { fetchImpl: s.fetchImpl, partBytes: 10, sleep: noSleep });
    expect(s.calls.filter((c) => c.method === "PUT").map((c) => c.size)).toEqual([5]);
  });

  it("retries a part after a network error or 5xx", async () => {
    const s = fakeServer({ failPut: (n) => (n === 0 ? "net" : n === 1 ? new Response("x", { status: 503 }) : null) });
    await uploadRecording("m1", file(5), { fetchImpl: s.fetchImpl, partBytes: 10, sleep: noSleep });
    expect(s.calls.filter((c) => c.method === "PUT")).toHaveLength(3);
  });

  it("a 4xx stops at once with the message from the server", async () => {
    const s = fakeServer({
      failPut: () => Response.json({ code: "TOO_LARGE", message: "파일이 너무 커요 (최대 1GB)" }, { status: 413 }),
    });
    await expect(uploadRecording("m1", file(5), { fetchImpl: s.fetchImpl, sleep: noSleep })).rejects.toMatchObject({
      code: "TOO_LARGE", message: "파일이 너무 커요 (최대 1GB)",
    });
    expect(s.calls.filter((c) => c.method === "PUT")).toHaveLength(1);
    expect(s.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("gives up after the retries", async () => {
    const s = fakeServer({ failPut: () => "net" });
    await expect(uploadRecording("m1", file(5), { fetchImpl: s.fetchImpl, sleep: noSleep, retries: 2 })).rejects.toBeInstanceOf(UploadError);
    expect(s.calls.filter((c) => c.method === "PUT")).toHaveLength(3);
  });
});
