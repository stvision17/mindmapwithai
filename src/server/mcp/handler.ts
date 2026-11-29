import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { DB } from "@/server/db/client";
import type { CollabHandle } from "@/server/runtime";
import { resolveToken } from "@/server/services/apiTokens";
import { pathOf } from "@/server/requestPath";
import { buildMcpServer, type KeyedQueue } from "./tools";

export const MCP_PATH = "/mcp";
export const RATE_LIMIT_PER_MINUTE = 60;
const WINDOW_MS = 60_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

/** Never throws, even on a malformed request target (see pathOf). */
export function isMcpRequest(req: IncomingMessage): boolean {
  return pathOf(req) === MCP_PATH;
}

/**
 * Runs jobs one after another per key (map id), so concurrent MCP writes to one map do not
 * pile up full-document encodes. A failed job does not block the next one.
 */
export function createKeyedQueue(): KeyedQueue & { size(): number } {
  const tails = new Map<string, Promise<unknown>>();
  return {
    run<T>(key: string, job: () => Promise<T>): Promise<T> {
      const prev = tails.get(key) ?? Promise.resolve();
      const result = prev.then(job, job);
      const tail = result.catch(() => {});
      tails.set(key, tail);
      void tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key);
      });
      return result;
    },
    size: () => tails.size,
  };
}

class BodyError extends Error {
  constructor(
    readonly status: number,
    readonly rpcCode: number,
    message: string,
  ) {
    super(message);
  }
}

/** Reads and parses the JSON body; refuses oversized bodies, invalid JSON and batches. */
async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BodyError(413, -32600, "요청 본문이 너무 커요 (최대 2MB)");
    chunks.push(chunk as Buffer);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BodyError(400, -32700, "요청 본문이 올바른 JSON이 아니에요");
  }
  if (Array.isArray(body)) {
    // One message per POST keeps the per-token rate limit a limit on tool calls.
    throw new BodyError(400, -32600, "여러 요청을 한 번에(배치) 보낼 수 없어요. 요청은 하나씩 보내 주세요");
  }
  return body;
}

export interface McpHandlerDeps {
  db: DB;
  getCollab: () => CollabHandle | null;
  /** Requests per token per sliding minute (default 60). */
  limitPerMinute?: number;
  /** Per-map write queue shared with the meeting AI (server.ts `runtime.mapWrites`); default: its own. */
  writeQueue?: KeyedQueue;
  now?: () => number;
}

/** In-memory sliding window per token id. */
export function createRateLimiter(limit: number, now: () => number) {
  const hits = new Map<string, number[]>();
  let calls = 0;
  return {
    /** Records a request; false when the token is over its limit (the refused request is not counted). */
    take(key: string): { ok: true } | { ok: false; retryAfterSec: number } {
      const t = now();
      if (++calls % 1000 === 0) {
        for (const [k, list] of hits) if (!list.length || list[list.length - 1] <= t - WINDOW_MS) hits.delete(k);
      }
      const list = (hits.get(key) ?? []).filter((x) => x > t - WINDOW_MS);
      if (list.length >= limit) {
        hits.set(key, list);
        return { ok: false, retryAfterSec: Math.max(1, Math.ceil((list[0] + WINDOW_MS - t) / 1000)) };
      }
      list.push(t);
      hits.set(key, list);
      return { ok: true };
    },
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(body));
}

const rpcError = (code: number, message: string) => ({ jsonrpc: "2.0", error: { code, message }, id: null });

function bearer(req: IncomingMessage): string | null {
  const h = req.headers.authorization;
  if (typeof h !== "string") return null;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(h);
  return m ? m[1] : null;
}

/**
 * HTTP entry for `/mcp` (served by server.ts before Next, so proxy.ts never sees it).
 * Stateless Streamable HTTP: a fresh MCP server and transport per POST, no session id.
 * Order: Origin → 403, bearer → 401, rate limit → 429, non-POST → 405, then the body:
 * over 2 MB → 413, invalid JSON → 400, a JSON-RPC batch (array) → 400.
 */
export function createMcpHandler(deps: McpHandlerDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const limiter = createRateLimiter(deps.limitPerMinute ?? RATE_LIMIT_PER_MINUTE, deps.now ?? Date.now);
  const writeQueue = deps.writeQueue ?? createKeyedQueue();

  return async (req, res) => {
    try {
      // DNS-rebinding guard: CLI clients send no Origin; browsers always do on cross-origin POSTs.
      if (req.headers.origin !== undefined) {
        sendJson(res, 403, { error: "브라우저에서는 이 주소를 쓸 수 없어요" });
        return;
      }
      const token = bearer(req);
      const who = token ? await resolveToken(deps.db, token) : null;
      if (!who) {
        sendJson(
          res,
          401,
          { error: "토큰이 없거나 올바르지 않아요. 설정 화면에서 개인 토큰을 발급해 Authorization: Bearer <토큰> 으로 보내세요" },
          { "www-authenticate": 'Bearer realm="mindmap"' },
        );
        return;
      }
      const rate = limiter.take(who.tokenId);
      if (!rate.ok) {
        sendJson(res, 429, rpcError(-32029, `요청이 너무 많아요. 토큰당 1분에 ${deps.limitPerMinute ?? RATE_LIMIT_PER_MINUTE}번까지예요. ${rate.retryAfterSec}초 뒤 다시 시도하세요`), {
          "retry-after": String(rate.retryAfterSec),
        });
        return;
      }
      if (req.method !== "POST") {
        // stateless: no standalone SSE stream (GET) and no session to end (DELETE)
        sendJson(res, 405, rpcError(-32000, "POST만 지원해요"), { allow: "POST" });
        return;
      }
      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        if (!(err instanceof BodyError)) throw err;
        sendJson(res, err.status, rpcError(err.rpcCode, err.message));
        return;
      }

      const server = buildMcpServer({
        db: deps.db,
        collab: deps.getCollab(),
        tokenId: who.tokenId,
        userId: who.userId,
        writeQueue,
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        maxRequestBodySize: MAX_BODY_BYTES,
      });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      console.error("[mcp] request failed:", err instanceof Error ? err.message : err);
      sendJson(res, 500, rpcError(-32603, "서버 오류로 요청을 처리하지 못했어요"));
    }
  };
}
