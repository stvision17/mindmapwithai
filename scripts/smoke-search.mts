/**
 * One real web-search 가지 늘리기 call, for the controller to run once by hand:
 *   npx tsx scripts/smoke-search.mts [--category 뉴스|논문|블로그|SNS|ALL] [--outline "<outline>"]
 *   (ENV_FILE defaults to .env)
 * --outline: an indented "- text" outline ("\n" may be written literally); its LAST line is
 *   the target node, its ancestors form the path and the lines at the same level under the
 *   same parent are the siblings. Default "- 2026년 AI 뉴스 검색".
 * --category: a label (뉴스…) or id (news, paper, blog, sns, all); default = what the target's
 *   text names, else ALL (as the dialog preselects).
 * Uses the production path (createAnthropicAiClient + searchExpandBranch). Prints the exact
 * web search tool object sent. Needs only ANTHROPIC_API_KEY; no database. Never prints the key.
 */
import path from "node:path";
import { config as loadEnv } from "dotenv";
import { createAnthropicAiClient, webSearchTool, type AiClient, type AiUsage } from "../src/server/ai/client";
import { DEFAULT_MODELS, kstDate, MAX_SEARCHES, SEARCH_CATEGORY_CONFIG, searchExpandBranch } from "../src/server/ai/branch";
import { parseOutline } from "../src/lib/mindmap/outline";
import {
  categoryFromText,
  isSearchCategory,
  SEARCH_CATEGORIES,
  SEARCH_CATEGORY_LABELS,
  type SearchCategory,
} from "../src/lib/mindmap/searchCategory";
import { estimateCostUsd } from "../src/server/ai/usage";

const envFile = process.env.ENV_FILE ?? ".env";
loadEnv({ path: path.resolve(process.cwd(), envFile), quiet: true });

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = process.argv[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`--${name} needs a value`);
  return v;
}

const OUTLINE = (arg("outline") ?? "- 2026년 AI 뉴스 검색").replace(/\\n/g, "\n");

/** The last outline line as the target: its path, siblings and children (none). */
function target(outline: string) {
  const items = parseOutline(outline);
  if (!items.length) throw new Error("--outline is empty");
  const last = items.length - 1;
  const path: string[] = [];
  let depth = items[last].depth;
  path.unshift(items[last].text);
  let parent = -1;
  for (let i = last - 1; i >= 0 && depth > 0; i--) {
    if (items[i].depth === depth - 1) {
      if (parent < 0) parent = i;
      path.unshift(items[i].text);
      depth--;
    }
  }
  const siblings: string[] = [];
  for (let i = parent + 1; i < last; i++) {
    if (items[i].depth < items[last].depth) break;
    if (items[i].depth === items[last].depth) siblings.push(items[i].text);
  }
  return { nodePath: path, siblings };
}

function categoryArg(text: string): SearchCategory {
  const raw = arg("category");
  if (raw === undefined) return categoryFromText(text);
  const byLabel = SEARCH_CATEGORIES.find((c) => SEARCH_CATEGORY_LABELS[c].toLowerCase() === raw.toLowerCase());
  const c = byLabel ?? raw.toLowerCase();
  if (!isSearchCategory(c)) throw new Error(`--category must be one of ${SEARCH_CATEGORIES.map((x) => SEARCH_CATEGORY_LABELS[x]).join(", ")}`);
  return c;
}

async function main() {
  const { nodePath, siblings } = target(OUTLINE);
  const category = categoryArg(nodePath[nodePath.length - 1]);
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
  console.log(`category=${category} (${SEARCH_CATEGORY_LABELS[category]}) path=${JSON.stringify(nodePath)} siblings=${JSON.stringify(siblings)}`);
  // The tool of the first request (a pause_turn continuation only lowers max_uses).
  console.log(`tool=${JSON.stringify(webSearchTool(MAX_SEARCHES, SEARCH_CATEGORY_CONFIG[category].tool))}`);
  const t0 = Date.now();
  let ideas: Awaited<ReturnType<typeof searchExpandBranch>> = [];
  let failure: unknown;
  try {
    ideas = await searchExpandBranch(client, { nodePath, siblings, children: [], model, now, category });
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
