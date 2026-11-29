/** Browser side of the recording upload: 5 MB parts, in order, resumable, then "complete". */
export const PART_BYTES = 5 * 1024 * 1024;

export class UploadError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "UploadError";
  }
}

export type UploadProgress = { sentBytes: number; totalBytes: number; part: number; parts: number };

export type UploadOptions = {
  onProgress?: (p: UploadProgress) => void;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  partBytes?: number;
  /** Retries of one part after a network error / 5xx (default 3, waiting 1 s, 2 s, 4 s). */
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
};

async function failure(res: Response): Promise<UploadError> {
  let code = "INTERNAL";
  let message = "업로드하지 못했어요";
  try {
    const j = (await res.json()) as { code?: string; message?: string };
    if (typeof j.code === "string") code = j.code;
    if (typeof j.message === "string") message = j.message;
  } catch {}
  return new UploadError(code, message);
}

/**
 * Uploads `file` to the meeting and queues it. Parts the server already has (from an interrupted try) are
 * skipped. A 4xx stops at once with the server's message; network errors and 5xx retry the part.
 */
export async function uploadRecording(meetingId: string, file: File, o: UploadOptions = {}): Promise<{ durationMs: number }> {
  const f = o.fetchImpl ?? fetch.bind(globalThis);
  const size = o.partBytes ?? PART_BYTES;
  const retries = o.retries ?? 3;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const base = `/api/meetings/${encodeURIComponent(meetingId)}/upload`;
  const parts = Math.max(1, Math.ceil(file.size / size));
  const aborted = () => new UploadError("ABORTED", "업로드를 멈췄어요");

  // the file's identity rides on every request, so the server never mixes parts of two files
  const ident = { name: file.name, size: String(file.size), lastModified: String(file.lastModified) };
  const head = await f(`${base}?${new URLSearchParams({ total: String(parts), ...ident })}`, { signal: o.signal });
  if (!head.ok) throw await failure(head);
  const have = new Set(((await head.json()) as { received: number[] }).received);

  let sent = 0;
  for (let i = 0; i < parts; i++) {
    const len = Math.min(size, file.size - i * size);
    if (have.has(i)) {
      sent += len;
      continue;
    }
    const blob = file.slice(i * size, i * size + len);
    const url = `${base}?${new URLSearchParams({ index: String(i), total: String(parts), ...ident })}`;
    for (let attempt = 0; ; attempt++) {
      if (o.signal?.aborted) throw aborted();
      let res: Response | null = null;
      try {
        res = await f(url, { method: "PUT", body: blob, headers: { "Content-Type": "application/octet-stream" }, signal: o.signal });
      } catch {
        if (o.signal?.aborted) throw aborted();
      }
      if (res?.ok) break;
      if (res && res.status < 500) throw await failure(res);
      if (attempt >= retries) throw res ? await failure(res) : new UploadError("NETWORK", "네트워크가 불안정해요. 다시 시도해 주세요");
      await sleep(1000 * 2 ** attempt);
    }
    sent += len;
    o.onProgress?.({ sentBytes: sent, totalBytes: file.size, part: i + 1, parts });
  }

  const done = await f(`${base}/complete`, { method: "POST", signal: o.signal });
  if (!done.ok) throw await failure(done);
  return (await done.json()) as { durationMs: number };
}
