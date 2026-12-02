import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod";
import { AppError } from "@/server/errors";

export type AiFeature =
  | "expand" | "organize" | "reduce" | "summarize" | "document" | "recheck" | "meeting_interim" | "meeting_final" | "meeting_terms" | "meeting_complete";
export type AiEffort = "low" | "medium" | "high";

/** Token usage of one model call; `model` is the model that actually served it. */
export interface AiUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Web searches billed on this call (`usage.server_tool_use.web_search_requests`); absent = 0. */
  webSearches?: number;
}

export interface AiRequest<T> {
  feature: AiFeature;
  model: string;
  /** Fixed per feature (cached); never contains user content. */
  system: string;
  /** Per-request content (map text). */
  prompt: string;
  schema: z.ZodType<T>;
  effort: AiEffort;
  maxTokens?: number;
  /**
   * Per-request SDK options (absent = the client defaults: 120 s, 2 retries). Long requests such as the meeting
   * final report set a longer timeout and fewer retries; the CLI uses `timeoutMs` as its own limit too.
   */
  timeoutMs?: number;
  maxRetries?: number;
  /** Called once per model call with its token usage (also when the result is later rejected). */
  onUsage?: (u: AiUsage) => void;
}

/** Options of the web search tool set per search category (SDK `WebSearchTool20250305` names). */
export type SearchToolOptions = Pick<Anthropic.Messages.WebSearchTool20250305, "allowed_domains" | "blocked_domains" | "user_location">;

/** A request that may use Anthropic's server-side web search (API only, never the CLI). */
export interface AiSearchRequest<T> extends AiRequest<T> {
  /** Web searches allowed over the whole call (pause_turn continuations included). */
  maxSearches: number;
  /** Search category, for the server warn line (and the AI_FAKE fake). */
  category?: string;
  /** Domain / location options merged into the web search tool on every round. */
  toolOptions?: SearchToolOptions;
}

/** The web search tool of one request: `max_uses` plus the category's options (none for ALL). */
export function webSearchTool(maxUses: number, o: SearchToolOptions = {}): Anthropic.Messages.WebSearchTool20250305 {
  if (o.allowed_domains && o.blocked_domains) throw new Error("allowed_domains and blocked_domains cannot both be set");
  return { type: WEB_SEARCH_TOOL, name: "web_search", max_uses: maxUses, ...o };
}

export interface AiSearchResult<T> {
  output: T;
  /** Every URL that appeared in the response's actual web search results (any round). */
  resultUrls: string[];
  /** Web searches billed over all rounds. */
  searches: number;
  /** The final response, for a server-side warning when its ideas turn out unusable. */
  diag?: SearchDiag;
}

/** What a failed search answer looked like (no prompt, no key). */
export interface SearchDiag {
  /** Search category (absent = all). */
  category?: string;
  stopReason: string | null;
  blockTypes: string[];
  searches: number;
  text: string;
}

/** One console.warn line describing an unusable search answer. */
export function warnSearchAnswer(why: string, d: SearchDiag): void {
  const counts: Record<string, number> = {};
  for (const t of d.blockTypes) counts[t] = (counts[t] ?? 0) + 1;
  console.warn(
    `[ai search] ${why}: category=${d.category ?? "all"} stop_reason=${d.stopReason} blocks=${JSON.stringify(counts)} searches=${d.searches} text=${JSON.stringify(d.text.slice(0, 500))}`,
  );
}

export interface AiClient {
  generate<T>(req: AiRequest<T>): Promise<T>;
  /** Web search request; absent on clients that cannot search. */
  search?<T>(req: AiSearchRequest<T>): Promise<AiSearchResult<T>>;
}

export const SEARCH_REFUSED_MESSAGE = "검색은 API 크레딧이 있을 때만 쓸 수 있어요";
/** Requests per search call, pause_turn continuations included. */
export const MAX_SEARCH_ROUNDS = 3;
/**
 * Basic web search (no dynamic filtering): with `web_search_20260209` the results were
 * filtered inside code execution and the model answered with no ideas (live smoke,
 * 2026-11-28); the basic tool puts the results, with their URLs, straight into context.
 */
export const WEB_SEARCH_TOOL = "web_search_20250305";

export const REFUSAL_MESSAGE = "AI가 이 요청을 처리하지 못했습니다";

/** Models that get the server-side refusal fallback (Haiku has none). */
const FALLBACK_MODELS = new Set(["claude-sonnet-5-5", "claude-opus-5-5"]);
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/**
 * Errors that mean "the API account is out of credit". Nothing else flips the exhausted
 * state: rate limits (429, including spend caps), auth errors, other 400s, 5xx/529 and
 * network failures never do.
 * - HTTP 402 with error type `billing_error`: claude-api skill shared/error-codes.md
 *   ("402 billing_error — Billing or payment problem") and the live errors page.
 * - HTTP 400 `invalid_request_error` whose message names the credit balance: the
 *   historical shape of a low balance ("Your credit balance is too low to access the
 *   Anthropic API…"). Accepted by controller ruling (2026-11-27), since the user wants the
 *   master-only CLI fallback whenever credits run out.
 */
export function isCreditExhaustedError(e: unknown): boolean {
  if (!(e instanceof Anthropic.APIError)) return false;
  if (e.status === 402 && e.type === "billing_error") return true;
  return e.status === 400 && e.type === "invalid_request_error" && /credit balance/i.test(e.apiMessage ?? "");
}

type ParseFn = (params: Record<string, unknown>, options?: Record<string, unknown>) => Promise<unknown>;
/** The slice of the SDK this client uses (injectable for tests). */
export interface AnthropicLike {
  messages: { parse: ParseFn; create: ParseFn };
  beta: { messages: { parse: ParseFn } };
}

type ParsedMessage = {
  model?: string;
  stop_reason?: string | null;
  parsed_output?: unknown;
  usage?: {
    input_tokens?: number | null;
    output_tokens?: number | null;
    cache_read_input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
    server_tool_use?: { web_search_requests?: number | null } | null;
  };
};

type Block = { type?: string; text?: unknown; content?: unknown };
type SearchMessage = ParsedMessage & { content?: Block[] };

/**
 * End index (exclusive) of the balanced {...} starting at `start`, aware of JSON strings;
 * -1 when it never closes.
 */
function balancedEnd(text: string, start: number): number {
  let depth = 0;
  let inStr = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

/** Every JSON object in `text`, in order (a parsed object's inner objects are skipped). */
function jsonObjects(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (let i = text.indexOf("{"); i >= 0; i = text.indexOf("{", i + 1)) {
    const end = balancedEnd(text, i);
    if (end < 0) continue;
    try {
      const v: unknown = JSON.parse(text.slice(i, end));
      if (v && typeof v === "object" && !Array.isArray(v)) {
        out.push(v as Record<string, unknown>);
        i = end - 1;
      }
    } catch {}
  }
  return out;
}

/**
 * The JSON object in a text answer: from a ```json fence first, else anywhere in the text.
 * Stray braces in the surrounding prose are skipped; an object with an `ideas` key wins
 * over other objects. Undefined when there is none.
 */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1];
  for (const candidate of [fenced, text]) {
    if (!candidate) continue;
    const objs = jsonObjects(candidate);
    const best = objs.find((o) => "ideas" in o) ?? objs[0];
    if (best) return best;
  }
  return undefined;
}

/** URLs of the `web_search_result` entries in `web_search_tool_result` blocks (an error result has none). */
export function searchResultUrls(content: Block[] | undefined): string[] {
  const urls: string[] = [];
  for (const b of content ?? []) {
    if (b?.type !== "web_search_tool_result" || !Array.isArray(b.content)) continue;
    for (const r of b.content as { type?: string; url?: unknown }[]) {
      if (r?.type === "web_search_result" && typeof r.url === "string") urls.push(r.url);
    }
  }
  return urls;
}

/**
 * The answer text of the final response: every text block after its last server-tool
 * block, joined (a cited answer arrives split over several text blocks).
 */
function finalText(content: Block[] | undefined): string {
  const blocks = content ?? [];
  let start = 0;
  blocks.forEach((b, i) => {
    if (b?.type && b.type !== "text" && b.type !== "thinking" && b.type !== "redacted_thinking") start = i + 1;
  });
  const pick = (from: number) =>
    blocks
      .slice(from)
      .filter((b) => b?.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("");
  return pick(start) || pick(0);
}

function usageOf(res: ParsedMessage, requested: string): AiUsage {
  const u = res.usage ?? {};
  return {
    model: res.model ?? requested,
    inputTokens: u.input_tokens ?? 0,
    outputTokens: u.output_tokens ?? 0,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
  };
}

/** One search request's outcome, for diagnostics (scripts/smoke-search.mts). */
export type SearchRoundInfo = { /** The answer text of this round (diagnostics). */ text?: string; round: number; stopReason: string | null; blockTypes: string[] };

export function createAnthropicAiClient(
  apiKey: string,
  o: { sdk?: AnthropicLike; onSearchRound?: (info: SearchRoundInfo) => void } = {},
): AiClient {
  const sdk =
    o.sdk ?? (new Anthropic({ apiKey, timeout: 120_000, maxRetries: 2 }) as unknown as AnthropicLike);
  return {
    async generate<T>(req: AiRequest<T>): Promise<T> {
      const base = {
        model: req.model,
        max_tokens: req.maxTokens ?? 8000,
        // The system prompt is fixed per feature, so it is cached across requests.
        system: [{ type: "text" as const, text: req.system, cache_control: { type: "ephemeral" as const } }],
        messages: [{ role: "user" as const, content: req.prompt }],
      };
      // No `thinking`/`temperature`: adaptive thinking is the default on these models and
      // sampling parameters are rejected. Depth is set with effort.
      const options =
        req.timeoutMs !== undefined || req.maxRetries !== undefined
          ? {
              ...(req.timeoutMs !== undefined ? { timeout: req.timeoutMs } : {}),
              ...(req.maxRetries !== undefined ? { maxRetries: req.maxRetries } : {}),
            }
          : undefined;
      const res = (
        FALLBACK_MODELS.has(req.model)
          ? await sdk.beta.messages.parse({
              ...base,
              betas: [FALLBACK_BETA],
              fallbacks: "default",
              output_config: { effort: req.effort, format: betaZodOutputFormat(req.schema) },
            } satisfies Anthropic.Beta.Messages.MessageCreateParamsNonStreaming, options)
          : await sdk.messages.parse({
              ...base,
              output_config: { effort: req.effort, format: zodOutputFormat(req.schema) },
            } satisfies Anthropic.Messages.MessageCreateParamsNonStreaming, options)
      ) as ParsedMessage;

      req.onUsage?.(usageOf(res, req.model));
      if (res.stop_reason === "refusal") throw new AppError("VALIDATION", REFUSAL_MESSAGE);
      if (res.stop_reason === "max_tokens" || res.parsed_output == null) {
        throw new AppError("VALIDATION", REFUSAL_MESSAGE);
      }
      return res.parsed_output as T;
    },

    /**
     * Web search with `web_search_20250305` (basic). The answer is JSON in text, validated with the
     * request's zod schema: structured outputs are documented as incompatible with
     * citations, which web search answers carry. Plain `messages.create` with no server-side
     * fallback and `maxRetries: 0`: a retry or a re-run on another model could bill the
     * searches twice. A `pause_turn` is continued by sending the paused assistant turn back
     * unchanged (no extra user message), at most MAX_SEARCH_ROUNDS requests in total. Usage
     * is reported after every request, so a later failure still logs what was billed.
     */
    async search<T>(req: AiSearchRequest<T>): Promise<AiSearchResult<T>> {
      const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: req.prompt }];
      const urls = new Set<string>();
      let searches = 0;
      for (let round = 1; ; round++) {
        // `max_uses` may count per request, so a continuation gets only what is left of the
        // call's budget (the API needs max_uses >= 1; a spent budget stops before this).
        const tools: Anthropic.Messages.WebSearchTool20250305[] = [webSearchTool(req.maxSearches - searches, req.toolOptions)];
        const params = {
          model: req.model,
          max_tokens: req.maxTokens ?? 16000,
          system: req.system,
          messages: [...messages],
          tools,
          output_config: { effort: req.effort },
        } satisfies Anthropic.Messages.MessageCreateParamsNonStreaming;
        let res: SearchMessage;
        try {
          res = (await sdk.messages.create(params, { maxRetries: 0, timeout: 180_000 })) as SearchMessage;
        } catch (e) {
          // E.g. a 400 for a domain list or location the API rejects: name the category (no prompt, no key).
          const err = e as { status?: unknown; type?: unknown };
          console.warn(
            `[ai search] request failed: category=${req.category ?? "all"} round=${round} status=${String(err?.status ?? "-")} type=${String(err?.type ?? "-")}`,
          );
          throw e;
        }
        o.onSearchRound?.({ round, stopReason: res.stop_reason ?? null, blockTypes: (res.content ?? []).map((b) => String(b?.type)), text: finalText(res.content) });
        const n = res.usage?.server_tool_use?.web_search_requests ?? 0;
        searches += n;
        req.onUsage?.({ ...usageOf(res, req.model), webSearches: n });
        for (const u of searchResultUrls(res.content)) urls.add(u);

        if (res.stop_reason === "pause_turn") {
          if (round >= MAX_SEARCH_ROUNDS || searches >= req.maxSearches) {
            throw new AppError("VALIDATION", "검색이 너무 오래 걸려서 멈췄어요. 다시 시도해 주세요");
          }
          messages.push({ role: "assistant", content: (res.content ?? []) as Anthropic.Messages.ContentBlockParam[] });
          continue;
        }
        const text = finalText(res.content);
        const diag: SearchDiag = {
          ...(req.category ? { category: req.category } : {}),
          stopReason: res.stop_reason ?? null,
          blockTypes: (res.content ?? []).map((b) => String(b?.type)),
          searches,
          text,
        };
        if (res.stop_reason === "refusal" || res.stop_reason === "max_tokens") {
          warnSearchAnswer("stopped", diag);
          throw new AppError("VALIDATION", REFUSAL_MESSAGE);
        }
        const parsed = req.schema.safeParse(extractJson(text));
        if (!parsed.success) {
          warnSearchAnswer("unparsable answer", diag);
          throw new AppError("VALIDATION", REFUSAL_MESSAGE);
        }
        return { output: parsed.data, resultUrls: [...urls], searches, diag };
      }
    },
  };
}
