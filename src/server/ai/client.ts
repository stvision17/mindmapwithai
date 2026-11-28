import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod";
import { AppError } from "@/server/errors";

export type AiFeature = "expand" | "organize" | "reduce" | "summarize" | "document" | "recheck";
export type AiEffort = "low" | "medium" | "high";

/** Token usage of one model call; `model` is the model that actually served it. */
export interface AiUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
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
  /** Called once per model call with its token usage (also when the result is later rejected). */
  onUsage?: (u: AiUsage) => void;
}

export interface AiClient {
  generate<T>(req: AiRequest<T>): Promise<T>;
}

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
  messages: { parse: ParseFn };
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
  };
};

export function createAnthropicAiClient(apiKey: string, o: { sdk?: AnthropicLike } = {}): AiClient {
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
      const res = (
        FALLBACK_MODELS.has(req.model)
          ? await sdk.beta.messages.parse({
              ...base,
              betas: [FALLBACK_BETA],
              fallbacks: "default",
              output_config: { effort: req.effort, format: betaZodOutputFormat(req.schema) },
            } satisfies Anthropic.Beta.Messages.MessageCreateParamsNonStreaming)
          : await sdk.messages.parse({
              ...base,
              output_config: { effort: req.effort, format: zodOutputFormat(req.schema) },
            } satisfies Anthropic.Messages.MessageCreateParamsNonStreaming)
      ) as ParsedMessage;

      const u = res.usage ?? {};
      req.onUsage?.({
        model: res.model ?? req.model,
        inputTokens: u.input_tokens ?? 0,
        outputTokens: u.output_tokens ?? 0,
        cacheReadTokens: u.cache_read_input_tokens ?? 0,
        cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
      });
      if (res.stop_reason === "refusal") throw new AppError("VALIDATION", REFUSAL_MESSAGE);
      if (res.stop_reason === "max_tokens" || res.parsed_output == null) {
        throw new AppError("VALIDATION", REFUSAL_MESSAGE);
      }
      return res.parsed_output as T;
    },
  };
}
