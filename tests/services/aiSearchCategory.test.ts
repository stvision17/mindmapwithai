import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { eq } from "drizzle-orm";
import { createTestDb } from "../helpers/testDb";
import { createMapRow, createProjectFor, createUser } from "../helpers/fixtures";
import type { DB } from "@/server/db/client";
import { map } from "@/server/db/schema";
import { fromOutline } from "@/lib/mindmap/outline";
import { getTree } from "@/lib/mindmap/doc";
import { setSetting } from "@/server/services/settings";
import { createAnthropicAiClient, webSearchTool } from "@/server/ai/client";
import { MAX_SEARCHES, SEARCH_CATEGORY_CONFIG, searchExpandBranch } from "@/server/ai/branch";
import { runAi, AI_KEYS } from "@/server/ai/service";
import { createFakeAiClient } from "@/server/ai/fake";
import { categoryFromText, isSearchCategory, SEARCH_CATEGORIES, type SearchCategory } from "@/lib/mindmap/searchCategory";

let db: DB;
beforeAll(async () => {
  db = await createTestDb();
});
beforeEach(async () => {
  await setSetting(db, AI_KEYS.exhausted, null);
  await setSetting(db, AI_KEYS.cliUser, null);
  await setSetting(db, "ai.monthlyLimit", 300);
});

const usage = (searches: number) => ({
  input_tokens: 100,
  output_tokens: 50,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  server_tool_use: { web_search_requests: searches, web_fetch_requests: 0 },
});
const results = (...urls: string[]) => ({
  type: "web_search_tool_result",
  tool_use_id: "srvtoolu_1",
  content: urls.map((url) => ({ type: "web_search_result", url, title: url, encrypted_content: "x", page_age: null })),
});
const answer = (text: string) => ({
  stop_reason: "end_turn",
  usage: usage(1),
  content: [results("https://arxiv.org/abs/1"), { type: "text", text }],
});

/** Fake SDK whose messages.create answers with `responses` in turn and records every request. */
function fakeSdk(responses: Record<string, unknown>[]) {
  const seen: Record<string, unknown>[] = [];
  const parse = async () => {
    throw new Error("parse must not be used for search");
  };
  const create = async (params: Record<string, unknown>) => {
    seen.push(structuredClone(params));
    const r = responses[seen.length - 1];
    if (!r) throw new Error("too many requests");
    return { model: params.model, ...r };
  };
  return { sdk: { messages: { parse, create }, beta: { messages: { parse } } }, seen };
}

const BLOG = ["blog.naver.com", "tistory.com", "brunch.co.kr", "velog.io", "medium.com", "substack.com", "dev.to"];
const SNS = ["reddit.com", "x.com", "twitter.com", "threads.net", "linkedin.com", "youtube.com"];
const PAPER = [
  "arxiv.org",
  "pubmed.ncbi.nlm.nih.gov",
  "semanticscholar.org",
  "kci.go.kr",
  "riss.kr",
  "dbpia.co.kr",
  "scienceon.kisti.re.kr",
  "ieeexplore.ieee.org",
  "dl.acm.org",
  "nature.com",
  "sciencedirect.com",
  "link.springer.com",
];
const base = { type: "web_search_20250305", name: "web_search", max_uses: 3 };
const EXPECTED_TOOLS: Record<SearchCategory, Record<string, unknown>> = {
  news: { ...base, blocked_domains: [...BLOG, ...SNS], user_location: { type: "approximate", country: "KR", timezone: "Asia/Seoul" } },
  paper: { ...base, allowed_domains: PAPER },
  blog: { ...base, allowed_domains: BLOG },
  sns: { ...base, allowed_domains: SNS },
  all: base,
};

describe("search categories", () => {
  it("node text preselects a category (earliest named wins; SNS in any case); otherwise ALL", () => {
    expect(categoryFromText("논문 검색")).toBe("paper");
    expect(categoryFromText("AI 뉴스 검색")).toBe("news");
    expect(categoryFromText("블로그 후기 검색")).toBe("blog");
    expect(categoryFromText("sns 반응 검색")).toBe("sns");
    expect(categoryFromText("블로그와 뉴스 검색")).toBe("blog");
    expect(categoryFromText("2026 AI 검색")).toBe("all");
    expect(SEARCH_CATEGORIES).toEqual(["news", "paper", "blog", "sns", "all"]);
    expect(isSearchCategory("paper")).toBe(true);
    for (const bad of ["논문", "ALL", "", null, 3, "web"]) expect(isSearchCategory(bad)).toBe(false);
  });

  it.each(SEARCH_CATEGORIES)("%s: the exact web search tool sent (one tool, never web_fetch) and its prompt line", async (category) => {
    const f = fakeSdk([answer('{"ideas":[{"text":"A","url":"https://arxiv.org/abs/1"}]}')]);
    const client = createAnthropicAiClient("k", { sdk: f.sdk as never });
    const ideas = await searchExpandBranch(client, { nodePath: ["x 검색"], siblings: [], children: [], category });
    expect(ideas).toEqual([{ text: "A", link: "https://arxiv.org/abs/1" }]);
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0].tools).toEqual([EXPECTED_TOOLS[category]]);
    expect(webSearchTool(MAX_SEARCHES, SEARCH_CATEGORY_CONFIG[category].tool)).toEqual(EXPECTED_TOOLS[category]);
    const prompt = (f.seen[0].messages as { content: string }[])[0].content;
    const line = SEARCH_CATEGORY_CONFIG[category].prompt;
    if (line) expect(prompt).toContain(line);
    else expect(prompt).not.toContain("Category:");
    if (category === "paper") expect(prompt).toMatch(/only the titles and abstracts/);
    if (category === "news") expect(prompt).toMatch(/news outlets.*newest first/);
  });

  it("no category = ALL: the tool is exactly as before", async () => {
    const f = fakeSdk([answer('{"ideas":[{"text":"A"}]}')]);
    await searchExpandBranch(createAnthropicAiClient("k", { sdk: f.sdk as never }), { nodePath: ["검색"], siblings: [], children: [] });
    expect(f.seen[0].tools).toEqual([base]);
  });

  it("a pause_turn continuation keeps the category's options (only max_uses drops)", async () => {
    const f = fakeSdk([
      { stop_reason: "pause_turn", usage: usage(2), content: [results("https://arxiv.org/abs/1")] },
      answer('{"ideas":[{"text":"A","url":"https://arxiv.org/abs/1"}]}'),
    ]);
    await searchExpandBranch(createAnthropicAiClient("k", { sdk: f.sdk as never }), { nodePath: ["논문 검색"], siblings: [], children: [], category: "paper" });
    expect(f.seen.map((p) => p.tools)).toEqual([[EXPECTED_TOOLS.paper], [{ ...EXPECTED_TOOLS.paper, max_uses: 1 }]]);
  });

  it("allowed_domains and blocked_domains are never sent together", () => {
    expect(() => webSearchTool(3, { allowed_domains: ["a.com"], blocked_domains: ["b.com"] })).toThrow();
    for (const c of SEARCH_CATEGORIES) {
      const t = SEARCH_CATEGORY_CONFIG[c].tool;
      expect(!!t.allowed_domains && !!t.blocked_domains).toBe(false);
    }
  });

  it("the server warn line names the category", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const f = fakeSdk([answer("못 찾았어요")]);
      await expect(
        searchExpandBranch(createAnthropicAiClient("k", { sdk: f.sdk as never }), { nodePath: ["sns 검색"], siblings: [], children: [], category: "sns" }),
      ).rejects.toMatchObject({ code: "VALIDATION" });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain("category=sns");
    } finally {
      warn.mockRestore();
    }
  });
});

it("a rejected request (e.g. a 400 for a domain list) logs the category and rethrows", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const boom = Object.assign(new Error("bad domain"), { status: 400, type: "invalid_request_error" });
    const create = async () => {
      throw boom;
    };
    const parse = async () => {
      throw new Error("no");
    };
    const client = createAnthropicAiClient("SECRET-KEY", { sdk: { messages: { parse, create }, beta: { messages: { parse } } } as never });
    await expect(searchExpandBranch(client, { nodePath: ["논문 검색"], siblings: [], children: [], category: "paper" })).rejects.toBe(boom);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain("category=paper");
    expect(line).toContain("status=400");
    expect(line).not.toContain("SECRET");
  } finally {
    warn.mockRestore();
  }
});

describe("runAi with a search category", () => {
  async function mapWith(outline: string, ownerName: string) {
    const owner = await createUser(db, { username: ownerName });
    const p = await createProjectFor(db, owner.id, `p-${ownerName}`);
    const m = await createMapRow(db, p.id, owner.id, "분류 맵");
    const doc = new Y.Doc();
    fromOutline(doc, outline);
    await db.update(map).set({ ydoc: Buffer.from(Y.encodeStateAsUpdate(doc)) }).where(eq(map.id, m.id));
    return { owner, map: m, doc };
  }

  it("the category reaches the tool; the output carries category and requested", async () => {
    const { owner, map: m, doc } = await mapWith("- 루트\n  - 논문 검색", "c_owner");
    const node = getTree(doc).children[0];
    const f = fakeSdk([answer('{"ideas":[{"text":"A","url":"https://arxiv.org/abs/1"}]}')]);
    const out = await runAi({ db, api: createAnthropicAiClient("k", { sdk: f.sdk as never }), cli: null }, owner.id, {
      feature: "expand",
      mapId: m.id,
      nodeId: node.id,
      category: "paper",
    });
    expect(out).toEqual({ feature: "expand", ideas: [{ text: "A", link: "https://arxiv.org/abs/1" }], search: true, category: "paper", requested: 5 });
    expect(f.seen[0].tools).toEqual([EXPECTED_TOOLS.paper]);
  });

  it("a category on a node without 검색 is ignored (plain expand)", async () => {
    const { owner, map: m, doc } = await mapWith("- 루트\n  - 논문", "c_plain");
    const node = getTree(doc).children[0];
    const out = await runAi({ db, api: createFakeAiClient(), cli: null }, owner.id, { feature: "expand", mapId: m.id, nodeId: node.id, category: "paper" });
    expect(out).toMatchObject({ feature: "expand" });
    expect(out).not.toHaveProperty("search");
  });

  it("AI_FAKE: SNS answers with fewer ideas than asked; other categories keep the usual five", async () => {
    const { owner, map: m, doc } = await mapWith("- 루트\n  - SNS 검색", "c_fake");
    const node = getTree(doc).children[0];
    const sns = await runAi({ db, api: createFakeAiClient(), cli: null }, owner.id, { feature: "expand", mapId: m.id, nodeId: node.id, category: "sns" });
    expect(sns).toMatchObject({ category: "sns", requested: 5 });
    expect(sns.feature === "expand" && sns.ideas.length).toBe(2);
    const news = await runAi({ db, api: createFakeAiClient(), cli: null }, owner.id, { feature: "expand", mapId: m.id, nodeId: node.id, category: "news" });
    expect(news.feature === "expand" && news.ideas.length).toBe(5);
  });
});
