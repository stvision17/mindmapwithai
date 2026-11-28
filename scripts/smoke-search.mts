/**
 * One real web-search 가지 늘리기 call, for the controller to run once by hand:
 *   npx tsx scripts/smoke-search.mts            (ENV_FILE defaults to .env)
 * Uses the production path (createAnthropicAiClient + searchExpandBranch) on a small fixed
 * outline. Needs only ANTHROPIC_API_KEY; no database. Never prints the key.
 */
import path from "node:path";
import { config as loadEnv } from "dotenv";
import { createAnthropicAiClient, type AiClient, type AiUsage } from "../src/server/ai/client";
import { DEFAULT_MODELS, kstDate, searchExpandBranch } from "../src/server/ai/branch";
import { estimateCostUsd } from "../src/server/ai/usage";

const envFile = process.env.ENV_FILE ?? ".env";
loadEnv({ path: path.resolve(process.cwd(), envFile), quiet: true });

const OUTLINE = "- 2026년 AI 뉴스 검색";

async function main() {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error(`ANTHROPIC_API_KEY is not set (ENV_FILE=${envFile})`);
  const model = process.env.SEARCH_MODEL ?? DEFAULT_MODELS.search;

  // Wraps the real client to print each round as it comes back (diagnostics only).
  const real = createAnthropicAiClient(key, {
    onSearchRound: (r) => {
      const counts: Record<string, number> = {};
      for (const t of r.blockTypes) counts[t] = (counts[t] ?? 0) + 1;
      console.log(`  [round ${r.round}] stop_reason=${r.stopReason} blocks=${JSON.stringify(counts)}`);
      console.log(`  [round ${r.round}] answer text:
${r.text ?? ""}
  [end answer]`);
    },
  });
  const rounds: AiUsage[] = [];
  let urls: string[] = [];
  const client: AiClient = {
    generate: (req) => real.generate(req),
    search: async (req) => {
      const r = await real.search!({ ...req, onUsage: (u) => rounds.push(u) });
      urls = r.resultUrls;
      console.log(`  parsed ideas (before filtering): ${JSON.stringify(r.output)}`);
      return r;
    },
  };

  const now = new Date();
  console.log(`ENV_FILE=${envFile} model=${model} today(KST)=${kstDate(now)} outline=${JSON.stringify(OUTLINE)}`);
  const t0 = Date.now();
  let ideas: Awaited<ReturnType<typeof searchExpandBranch>> = [];
  let failure: unknown;
  try {
    ideas = await searchExpandBranch(client, { nodePath: ["2026년 AI 뉴스 검색"], siblings: [], children: [], model, now });
  } catch (e) {
    failure = e;
  }
  const ms = Date.now() - t0;

  console.log("\n== ideas (link kept only if it was in the search results) ==");
  for (const i of ideas) console.log(`- ${i.text}${i.link ? `  <${i.link}>` : "  (no link)"}`);
  console.log(`\n== search result urls (${urls.length}) ==`);
  for (const u of urls) console.log(`  ${u}`);
  console.log("\n== usage per request ==");
  let cost = 0;
  rounds.forEach((u, k) => {
    const c = estimateCostUsd(u.model, u, model);
    cost += c;
    console.log(
      `  round ${k + 1}: model=${u.model} input=${u.inputTokens} output=${u.outputTokens} cacheRead=${u.cacheReadTokens} cacheWrite=${u.cacheWriteTokens} web_search_requests=${u.webSearches ?? 0} est=$${c.toFixed(4)}`,
    );
  });
  console.log(`\nrequests=${rounds.length} web_search_requests=${rounds.reduce((s, u) => s + (u.webSearches ?? 0), 0)} estimated cost=$${cost.toFixed(4)} wall=${(ms / 1000).toFixed(1)}s`);
  if (failure) {
    const e = failure as { status?: number; message?: string };
    console.error(`\nFAILED: ${e.status ? `HTTP ${e.status} ` : ""}${e.message ?? String(failure)}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
