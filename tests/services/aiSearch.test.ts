import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import * as Y from "yjs";
import { z } from "zod";
import Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import { createTestDb } from "../helpers/testDb";
import { createMapRow, createProjectFor, createUser } from "../helpers/fixtures";
import type { DB } from "@/server/db/client";
import { aiCallLog, aiUsage, map, user } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { fromOutline, toOutline } from "@/lib/mindmap/outline";
import { getTree } from "@/lib/mindmap/doc";
import { applyExpand } from "@/lib/mindmap/aiApply";
import { setSetting } from "@/server/services/settings";
import {
  createAnthropicAiClient,
  extractJson,
  SEARCH_REFUSED_MESSAGE,
  type AiClient,
  type AiRequest,
  type AiSearchRequest,
  type AiSearchResult,
} from "@/server/ai/client";
import { kstDate, searchExpandBranch, searchSystemPrompt } from "@/server/ai/branch";
import { estimateCostUsd, monthlyAiReport } from "@/server/ai/usage";
import { runAi, AI_KEYS } from "@/server/ai/service";
import { createClaudeCliClient, type CliExec } from "@/server/ai/cli";
import { createFakeAiClient } from "@/server/ai/fake";

let db: DB;
beforeAll(async () => {
  db = await createTestDb();
});
beforeEach(async () => {
  await setSetting(db, AI_KEYS.exhausted, null);
  await setSetting(db, AI_KEYS.cliUser, null);
  await setSetting(db, "ai.monthlyLimit", 300);
});

const schema = z.object({ ideas: z.array(z.object({ text: z.string(), url: z.string().nullish() })) });
const base: AiSearchRequest<z.infer<typeof schema>> = {
  feature: "expand",
  model: "claude-sonnet-5-5",
  system: "SYS",
  prompt: "P",
  schema,
  effort: "medium",
  maxSearches: 5,
};

const results = (...urls: string[]) => ({
  type: "web_search_tool_result",
  tool_use_id: "srvtoolu_1",
  caller: { type: "direct" },
  content: urls.map((url) => ({ type: "web_search_result", url, title: url, encrypted_content: "x", page_age: null })),
});
const toolUse = { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "q" }, caller: { type: "direct" } };
const usage = (searches: number) => ({
  input_tokens: 100,
  output_tokens: 50,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  server_tool_use: { web_search_requests: searches, web_fetch_requests: 0 },
});

/** Fake SDK whose messages.create answers with `responses` in turn. */
function fakeSdk(responses: Record<string, unknown>[]) {
  const seen: { params: Record<string, unknown>; options: Record<string, unknown> | undefined }[] = [];
  const parse = async () => {
    throw new Error("parse must not be used for search");
  };
  const create = async (params: Record<string, unknown>, options?: Record<string, unknown>) => {
    seen.push({ params: structuredClone(params), options });
    const r = responses[seen.length - 1];
    if (!r) throw new Error("too many requests");
    return { model: params.model, ...r };
  };
  return { sdk: { messages: { parse, create }, beta: { messages: { parse } } }, seen };
}

describe("Anthropic client search", () => {
  it("sends web_search_20250305 with max_uses, no retries, no fallbacks, no structured output", async () => {
    const f = fakeSdk([
      {
        stop_reason: "end_turn",
        usage: usage(2),
        content: [toolUse, results("https://a.example/1"), { type: "text", text: '{"ideas":[{"text":"A","url":"https://a.example/1"}]}' }],
      },
    ]);
    const onUsage = vi.fn();
    const out = await createAnthropicAiClient("k", { sdk: f.sdk as never }).search!({ ...base, onUsage });
    expect(out).toEqual({
      output: { ideas: [{ text: "A", url: "https://a.example/1" }] },
      resultUrls: ["https://a.example/1"],
      searches: 2,
      diag: {
        stopReason: "end_turn",
        blockTypes: ["server_tool_use", "web_search_tool_result", "text"],
        searches: 2,
        text: '{"ideas":[{"text":"A","url":"https://a.example/1"}]}',
      },
    });
    const { params, options } = f.seen[0];
    expect(params.tools).toEqual([{ type: "web_search_20250305", name: "web_search", max_uses: 5 }]);
    expect(params).not.toHaveProperty("fallbacks");
    expect(params).not.toHaveProperty("betas");
    expect(params).not.toHaveProperty("tool_choice");
    expect(params.output_config).toEqual({ effort: "medium" });
    expect(params.messages).toEqual([{ role: "user", content: "P" }]);
    expect(options?.maxRetries).toBe(0);
    expect(onUsage).toHaveBeenCalledWith({ model: "claude-sonnet-5-5", inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, webSearches: 2 });
  });

  it("continues a pause_turn by sending the paused turn back (no extra user message) and collects urls of every round", async () => {
    const paused = [toolUse, results("https://a.example/1")];
    const f = fakeSdk([
      { stop_reason: "pause_turn", usage: usage(1), content: paused },
      {
        stop_reason: "end_turn",
        usage: usage(1),
        content: [
          { ...toolUse, id: "srvtoolu_2" },
          // An error result carries no urls.
          { type: "web_search_tool_result", tool_use_id: "srvtoolu_2", content: { type: "web_search_tool_result_error", error_code: "unavailable" } },
          results("https://b.example/2"),
          // A cited answer split over several text blocks.
          { type: "text", text: '```json\n{"ideas":[{"text":"A",' },
          { type: "text", text: '"url":"https://a.example/1"}]}\n```', citations: [{ type: "web_search_result_location", url: "https://a.example/1" }] },
        ],
      },
    ]);
    const onUsage = vi.fn();
    const out = await createAnthropicAiClient("k", { sdk: f.sdk as never }).search!({ ...base, onUsage });
    expect(f.seen).toHaveLength(2);
    // The continuation gets only what is left of the call's search budget (5 - 1).
    expect(f.seen[0].params.tools).toEqual([{ type: "web_search_20250305", name: "web_search", max_uses: 5 }]);
    expect(f.seen[1].params.tools).toEqual([{ type: "web_search_20250305", name: "web_search", max_uses: 4 }]);
    expect(f.seen[1].params.messages).toEqual([
      { role: "user", content: "P" },
      { role: "assistant", content: paused },
    ]);
    expect(out.resultUrls).toEqual(["https://a.example/1", "https://b.example/2"]);
    expect(out.searches).toBe(2);
    expect(out.output.ideas[0].text).toBe("A");
    expect(onUsage).toHaveBeenCalledTimes(2);
  });

  it("stops after 3 requests in total when the turn stays paused (each round still logged)", async () => {
    const p = { stop_reason: "pause_turn", usage: usage(1), content: [toolUse, results("https://a.example/1")] };
    const f = fakeSdk([p, p, p, p]);
    const onUsage = vi.fn();
    const err = await createAnthropicAiClient("k", { sdk: f.sdk as never }).search!({ ...base, onUsage }).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(f.seen).toHaveLength(3);
    expect(onUsage).toHaveBeenCalledTimes(3);
  });

  it("a pause_turn after the whole search budget is spent stops without another request", async () => {
    const f = fakeSdk([
      { stop_reason: "pause_turn", usage: usage(2), content: [toolUse, results("https://a.example/1")] },
      { stop_reason: "pause_turn", usage: usage(1), content: [toolUse, results("https://a.example/2")] },
      { stop_reason: "end_turn", usage: usage(0), content: [{ type: "text", text: '{"ideas":[]}' }] },
    ]);
    const onUsage = vi.fn();
    const err = await createAnthropicAiClient("k", { sdk: f.sdk as never }).search!({ ...base, maxSearches: 3, onUsage }).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err.message).toBe("검색이 너무 오래 걸려서 멈췄어요. 다시 시도해 주세요");
    expect(f.seen).toHaveLength(2);
    expect(f.seen.map((s) => (s.params.tools as { max_uses: number }[])[0].max_uses)).toEqual([3, 1]);
    // Both billed rounds are still logged.
    expect(onUsage).toHaveBeenCalledTimes(2);
  });

  it("logs one server warning (stop_reason, block counts, searches, answer start; no prompt) for an unusable answer", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const long = "못 찾았어요 ".repeat(200);
      const req = { ...base, system: "SECRET-SYSTEM", prompt: "SECRET-PROMPT" };
      for (const [r, why] of [
        [{ stop_reason: "end_turn", usage: usage(2), content: [toolUse, results("https://a.example/1"), { type: "text", text: long }] }, "unparsable answer"],
        [{ stop_reason: "max_tokens", usage: usage(1), content: [{ type: "text", text: '{"ideas":[' }] }, "stopped"],
        [{ stop_reason: "refusal", usage: usage(0), content: [] }, "stopped"],
      ] as const) {
        warn.mockClear();
        const f = fakeSdk([r as never]);
        await expect(createAnthropicAiClient("SECRET-KEY", { sdk: f.sdk as never }).search!(req)).rejects.toMatchObject({ message: "AI가 이 요청을 처리하지 못했습니다" });
        expect(warn).toHaveBeenCalledTimes(1);
        const line = String(warn.mock.calls[0][0]);
        expect(line).toContain(why);
        expect(line).toContain(`stop_reason=${r.stop_reason}`);
        expect(line).not.toMatch(/SECRET/);
        if (why === "unparsable answer") {
          expect(line).toContain('blocks={"server_tool_use":1,"web_search_tool_result":1,"text":1}');
          expect(line).toContain("searches=2");
          expect(line).toContain(JSON.stringify(long.slice(0, 500)));
          expect(line).not.toContain(JSON.stringify(long.slice(0, 501)));
        }
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("an answer without valid JSON, a refusal or max_tokens is rejected", async () => {
    for (const r of [
      { stop_reason: "end_turn", usage: usage(1), content: [{ type: "text", text: "검색해 봤지만 못 찾았어요" }] },
      { stop_reason: "end_turn", usage: usage(1), content: [{ type: "text", text: '{"ideas":"x"}' }] },
      { stop_reason: "refusal", usage: usage(0), content: [] },
      { stop_reason: "max_tokens", usage: usage(1), content: [{ type: "text", text: '{"ideas":[' }] },
    ]) {
      const f = fakeSdk([r]);
      await expect(createAnthropicAiClient("k", { sdk: f.sdk as never }).search!(base)).rejects.toMatchObject({ code: "VALIDATION" });
    }
  });

  it("extractJson reads a fenced or bare object", () => {
    expect(extractJson('앞말 {"a":1} 뒷말')).toEqual({ a: 1 });
    expect(extractJson('```json\n{"a":2}\n```')).toEqual({ a: 2 });
    expect(extractJson("없음")).toBeUndefined();
  });

  it("extractJson skips stray braces in the surrounding prose", () => {
    const ideas = { ideas: [{ text: "A {괄호}", url: "https://a.example/1" }] };
    const j = JSON.stringify(ideas);
    // A non-JSON {note} before, braces after.
    expect(extractJson(`참고 {note} 결과: ${j} 끝 {x}`)).toEqual(ideas);
    // An unbalanced { in the prose before.
    expect(extractJson(`a { b ${j}`)).toEqual(ideas);
    // Braces and escaped quotes inside strings.
    const tricky = { ideas: [{ text: 'say "}" \\ {', url: null }] };
    expect(extractJson(`앞 ${JSON.stringify(tricky)} 뒤 }`)).toEqual(tricky);
    // Two objects: the one with `ideas` wins.
    expect(extractJson(`{"a":1} 그리고 ${j}`)).toEqual(ideas);
    // Without an `ideas` object the first object is returned.
    expect(extractJson('{"a":1} {"b":2}')).toEqual({ a: 1 });
    // A fence with prose braces around it, and a fence without an object falls back to the text.
    expect(extractJson("{x} ```json\n" + j + "\n``` {y}")).toEqual(ideas);
    expect(extractJson("```\n없음\n``` " + j)).toEqual(ideas);
  });
});

/** AiClient whose search answers with fixed ideas and result urls. */
function searchAi(ideas: { text: string; url?: string | null }[], resultUrls: string[], searches = 3) {
  const calls: AiSearchRequest<unknown>[] = [];
  const client: AiClient = {
    async generate() {
      throw new Error("generate must not be used for search");
    },
    async search<T>(req: AiSearchRequest<T>): Promise<AiSearchResult<T>> {
      calls.push(req as AiSearchRequest<unknown>);
      req.onUsage?.({ model: req.model, inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, webSearches: searches });
      return { output: req.schema.parse({ ideas }), resultUrls, searches };
    },
  };
  return { client, calls };
}

describe("searchExpandBranch", () => {
  it("keeps a url only when it is http(s) and appeared in the search results", async () => {
    const ai = searchAi(
      [
        { text: "공식 발표", url: "https://news.example/a" },
        { text: "지어낸 출처", url: "https://made-up.example/b" },
        { text: "스크립트", url: "javascript:alert(1)" },
        { text: "파일", url: "file:///etc/passwd" },
        { text: "출처 없음", url: null },
      ],
      ["https://news.example/a", "javascript:alert(1)", "file:///etc/passwd"],
    );
    const ideas = await searchExpandBranch(ai.client, { nodePath: ["루트", "AI 뉴스 검색"], siblings: [], children: [] });
    expect(ideas).toEqual([
      { text: "공식 발표", link: "https://news.example/a" },
      { text: "지어낸 출처" },
      { text: "스크립트" },
      { text: "파일" },
      { text: "출처 없음" },
    ]);
  });

  it("uses Sonnet 5.5 with max 3 searches and today's KST date", async () => {
    const ai = searchAi([{ text: "x", url: null }], []);
    // 2026-11-28 16:00 UTC is already 2026-11-29 in Seoul.
    const now = new Date("2026-11-28T16:00:00Z");
    await searchExpandBranch(ai.client, { nodePath: ["a 검색"], siblings: [], children: [], now });
    const req = ai.calls[0];
    expect(req.model).toBe("claude-sonnet-5-5");
    expect(req.maxSearches).toBe(3);
    expect(req.feature).toBe("expand");
    expect(kstDate(now)).toBe("2026-11-29");
    expect(req.system).toBe(searchSystemPrompt(now));
    expect(req.system).toContain("2026-11-29");
    expect(req.system).toMatch(/most recent reliable sources/);
  });

  it("no usable ideas: one server warning from the final answer, user message unchanged", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const client: AiClient = {
        generate: async () => ({}) as never,
        async search<T>(req: AiSearchRequest<T>): Promise<AiSearchResult<T>> {
          return {
            output: req.schema.parse({ ideas: [{ text: "  " }, { text: "기존" }] }),
            resultUrls: [],
            searches: 1,
            diag: { stopReason: "end_turn", blockTypes: ["text"], searches: 1, text: '{"ideas":[]}' },
          };
        },
      };
      await expect(searchExpandBranch(client, { nodePath: ["SECRET 검색"], siblings: [], children: ["기존"] })).rejects.toMatchObject({
        message: "AI가 새 아이디어를 찾지 못했습니다",
      });
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0][0]);
      expect(line).toContain("no usable ideas");
      expect(line).toContain("searches=1");
      expect(line).not.toContain("SECRET");
    } finally {
      warn.mockRestore();
    }
  });

  it("refuses on a client without search (the CLI)", async () => {
    const noSearch: AiClient = { generate: async () => ({}) as never };
    await expect(searchExpandBranch(noSearch, { nodePath: ["검색"], siblings: [], children: [] })).rejects.toMatchObject({
      code: "VALIDATION",
      message: SEARCH_REFUSED_MESSAGE,
    });
  });
});

async function mapWith(outline: string, ownerName: string) {
  const owner = await createUser(db, { username: ownerName });
  const p = await createProjectFor(db, owner.id, `p-${ownerName}`);
  const m = await createMapRow(db, p.id, owner.id, "검색 맵");
  const doc = new Y.Doc();
  fromOutline(doc, outline);
  await db.update(map).set({ ydoc: Buffer.from(Y.encodeStateAsUpdate(doc)) }).where(eq(map.id, m.id));
  return { owner, map: m, doc };
}

const OUTLINE = ["- 회사 계획", "  - 비밀 인수 대상 ACME", "  - 동향", "    - 2026년 AI 뉴스 검색", "      - 기존 아이디어", "    - 형제 항목"].join("\n");

describe("runAi with search", () => {
  it("sends only the path, siblings and children; logs web searches and their cost", async () => {
    const { owner, map: m, doc } = await mapWith(OUTLINE, "s_owner");
    const node = getTree(doc).children[1].children[0];
    const ai = searchAi([{ text: "새 소식", url: "https://news.example/a" }], ["https://news.example/a"], 3);
    const out = await runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "expand", mapId: m.id, nodeId: node.id });
    expect(out).toEqual({ feature: "expand", ideas: [{ text: "새 소식", link: "https://news.example/a" }], search: true, category: "all", requested: 5 });
    const prompt = ai.calls[0].prompt;
    expect(prompt).toContain("<node_path>회사 계획 > 동향 > 2026년 AI 뉴스 검색</node_path>");
    expect(prompt).toContain("- 형제 항목");
    expect(prompt).toContain("- 기존 아이디어");
    expect(prompt).not.toContain("ACME");
    expect(ai.calls[0].model).toBe("claude-sonnet-5-5");

    const [log] = await db.select().from(aiCallLog).where(eq(aiCallLog.userId, owner.id));
    expect(log).toMatchObject({ feature: "expand", model: "claude-sonnet-5-5", webSearches: 3, via: "api" });
    expect(log.costUsdEstimate).toBeCloseTo((1000 * 2 + 200 * 10) / 1e6 + 3 * 0.01, 9);
    const report = await monthlyAiReport(db, new Date());
    expect(report.webSearches).toBeGreaterThanOrEqual(3);
    expect(report.byUser.find((r) => r.userId === owner.id)?.webSearches).toBe(3);
    expect(toOutline(doc)).toBe(OUTLINE);
  });

  it("an admin-set search model is used; a model outside the search list falls back to Sonnet", async () => {
    const { owner, map: m, doc } = await mapWith(OUTLINE, "s_model");
    const node = getTree(doc).children[1].children[0];
    try {
      await setSetting(db, AI_KEYS.model("search"), "claude-opus-5-5");
      const a = searchAi([{ text: "x" }], []);
      await runAi({ db, api: a.client, cli: null }, owner.id, { feature: "expand", mapId: m.id, nodeId: node.id });
      expect(a.calls[0].model).toBe("claude-opus-5-5");
      await setSetting(db, AI_KEYS.model("search"), "claude-haiku-5-5");
      const b = searchAi([{ text: "y" }], []);
      await runAi({ db, api: b.client, cli: null }, owner.id, { feature: "expand", mapId: m.id, nodeId: node.id });
      expect(b.calls[0].model).toBe("claude-sonnet-5-5");
    } finally {
      await setSetting(db, AI_KEYS.model("search"), null);
    }
  });

  it("a node without 검색 still uses the plain expand (generate, whole outline, Haiku)", async () => {
    const { owner, map: m, doc } = await mapWith(OUTLINE, "s_plain");
    const node = getTree(doc).children[1];
    const calls: AiRequest<unknown>[] = [];
    const client: AiClient = {
      async generate<T>(req: AiRequest<T>) {
        calls.push(req as AiRequest<unknown>);
        req.onUsage?.({ model: req.model, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 });
        return req.schema.parse({ ideas: ["p1"] });
      },
      async search() {
        throw new Error("search must not be used");
      },
    };
    const out = await runAi({ db, api: client, cli: null }, owner.id, { feature: "expand", mapId: m.id, nodeId: node.id });
    expect(out).toEqual({ feature: "expand", ideas: [{ text: "p1" }] });
    expect(calls[0].model).toBe("claude-haiku-5-5");
    expect(calls[0].prompt).toContain("ACME");
  });

  const TEST_CLI_DIR = path.join(os.tmpdir(), "mindmap-ai-cli-search-test");
  const creditError = () =>
    Anthropic.APIError.generate(402, { type: "error", error: { type: "billing_error", message: "Your credit balance is too low." } }, undefined, new Headers());

  it("the master's CLI fallback refuses search without spawning and refunds the quota (already exhausted)", async () => {
    const { owner, map: m, doc } = await mapWith(OUTLINE, "s_master1");
    await db.update(user).set({ role: "admin" }).where(eq(user.id, owner.id));
    await setSetting(db, AI_KEYS.cliUser, owner.id);
    await setSetting(db, AI_KEYS.exhausted, { since: new Date().toISOString() });
    const exec = vi.fn<CliExec>();
    const cli = createClaudeCliClient({ exec, exePath: "C:/x/claude.exe", workDir: TEST_CLI_DIR });
    const node = getTree(doc).children[1].children[0];
    await expect(runAi({ db, api: null, cli }, owner.id, { feature: "expand", mapId: m.id, nodeId: node.id })).rejects.toMatchObject({
      code: "VALIDATION",
      message: SEARCH_REFUSED_MESSAGE,
    });
    expect(exec).not.toHaveBeenCalled();
    const [row] = await db.select().from(aiUsage).where(eq(aiUsage.userId, owner.id));
    expect(row?.count ?? 0).toBe(0);
  });

  it("a credit error during a master's search also ends in the refusal, not the CLI", async () => {
    const { owner, map: m, doc } = await mapWith(OUTLINE, "s_master2");
    await db.update(user).set({ role: "admin" }).where(eq(user.id, owner.id));
    await setSetting(db, AI_KEYS.cliUser, owner.id);
    const exec = vi.fn<CliExec>();
    const cli = createClaudeCliClient({ exec, exePath: "C:/x/claude.exe", workDir: TEST_CLI_DIR });
    const api: AiClient = {
      generate: async () => {
        throw creditError();
      },
      search: async () => {
        throw creditError();
      },
    };
    const node = getTree(doc).children[1].children[0];
    await expect(runAi({ db, api, cli }, owner.id, { feature: "expand", mapId: m.id, nodeId: node.id })).rejects.toMatchObject({
      message: SEARCH_REFUSED_MESSAGE,
    });
    expect(exec).not.toHaveBeenCalled();
    const [row] = await db.select().from(aiUsage).where(eq(aiUsage.userId, owner.id));
    expect(row?.count ?? 0).toBe(0);
  });

  it("the AI_FAKE client covers search: a bogus and a javascript: url are dropped", async () => {
    const { owner, map: m, doc } = await mapWith(OUTLINE, "s_fake");
    const node = getTree(doc).children[1].children[0];
    const out = await runAi({ db, api: createFakeAiClient(), cli: null }, owner.id, { feature: "expand", mapId: m.id, nodeId: node.id, count: 3 });
    expect(out).toEqual({
      feature: "expand",
      search: true,
      category: "all",
      requested: 3,
      ideas: [
        { text: "2026년 AI 뉴스 검색 검색 결과 1", link: "https://example.com/news/1" },
        { text: "2026년 AI 뉴스 검색 검색 결과 2" },
        { text: "2026년 AI 뉴스 검색 검색 결과 3" },
      ],
    });
  });

  it("estimateCostUsd prices web searches at $10 per 1,000", () => {
    expect(estimateCostUsd("claude-sonnet-5-5", { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, webSearches: 1000 })).toBeCloseTo(10, 9);
  });
});

describe("applyExpand with links", () => {
  it("sets an http(s) link on the new node and ignores any other scheme", () => {
    const doc = new Y.Doc();
    fromOutline(doc, "- 맵\n  - 검색");
    const target = getTree(doc).children[0];
    applyExpand(doc, target.id, [{ text: "a", link: "https://news.example/a" }, { text: "b", link: "javascript:alert(1)" }, { text: "c" }, "d"]);
    const kids = getTree(doc).children[0].children;
    expect(kids.map((k) => [k.text, k.link])).toEqual([
      ["a", "https://news.example/a"],
      ["b", null],
      ["c", null],
      ["d", null],
    ]);
  });
});
