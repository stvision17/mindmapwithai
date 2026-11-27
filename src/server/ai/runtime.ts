import { getRuntime } from "@/server/runtime";
import { createAnthropicAiClient, type AiClient } from "./client";
import { createClaudeCliClient } from "./cli";
import { createFakeAiClient } from "./fake";
import { recheckCredit } from "./service";

export interface AiRuntime {
  api: AiClient | null;
  cli: AiClient | null;
  fake: boolean;
  recheckTimer: ReturnType<typeof setInterval> | null;
}

const RECHECK_MS = 60 * 60 * 1000;

/**
 * Process-wide AI clients, kept on the shared runtime so the custom server and Next's
 * bundled route handlers use one CLI queue and one recheck timer. With AI_FAKE=1 only the
 * fake client exists: no API client, no CLI, no timer.
 */
export function getAi(): AiRuntime {
  const rt = getRuntime();
  if (rt.ai) return rt.ai;
  if (process.env.AI_FAKE === "1") {
    rt.ai = { api: createFakeAiClient(), cli: null, fake: true, recheckTimer: null };
    return rt.ai;
  }
  const key = process.env.ANTHROPIC_API_KEY;
  const api = key ? createAnthropicAiClient(key) : null;
  const ai: AiRuntime = { api, cli: createClaudeCliClient(), fake: false, recheckTimer: null };
  if (api) {
    ai.recheckTimer = setInterval(() => {
      // Cheap when not exhausted: just one settings read.
      recheckCredit(getRuntime().db, api).catch((e) => console.error("AI credit recheck", e));
    }, RECHECK_MS);
    ai.recheckTimer.unref?.();
  }
  rt.ai = ai;
  return ai;
}
