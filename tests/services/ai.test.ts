import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import * as Y from "yjs";
import { z } from "zod";
import Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import { createTestDb } from "../helpers/testDb";
import { createMapRow, createProjectFor, createUser } from "../helpers/fixtures";
import type { DB } from "@/server/db/client";
import { aiCallLog, aiUsage, map, mapMember, meeting, meetingAttendee, meetingSegment, user } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { fromOutline, toOutline } from "@/lib/mindmap/outline";
import { addChild, getTree, SPAN_KEY } from "@/lib/mindmap/doc";
import { branchRefs } from "@/server/ai/refs";
import { getSetting, setSetting } from "@/server/services/settings";
import type { AiClient, AiRequest } from "@/server/ai/client";
import { createAnthropicAiClient, isCreditExhaustedError } from "@/server/ai/client";
import {
  expandBranch, organizeBranch, reduceBranch, splitBranch, summarizeMap, mapToDocument, SPLIT_SYSTEM_PROMPT, ORGANIZE_MEETING_SYSTEM,
  SPLIT_MEETING_SYSTEM, SYSTEM_PROMPTS,
} from "@/server/ai/branch";
import { createFakeAiClient } from "@/server/ai/fake";
import { checkAndRecordUsage, estimateCostUsd, monthlyAiReport } from "@/server/ai/usage";
import { runAi, runAiCall, recheckCredit, AI_KEYS } from "@/server/ai/service";
import { createClaudeCliClient, buildCliArgs, cliEnv, type CliExec } from "@/server/ai/cli";

let db: DB;
/** Throwaway working folder for the (fake) CLI runs. */
const TEST_CLI_DIR = path.join(os.tmpdir(), "mindmap-ai-cli-test");

beforeAll(async () => {
  db = await createTestDb();
});

/** Fake AiClient: records requests, answers with `answer(req)` and reports usage. */
function fakeAi(answer: (req: AiRequest<unknown>) => unknown, usage = { inputTokens: 1000, outputTokens: 200 }) {
  const calls: AiRequest<unknown>[] = [];
  const client: AiClient = {
    async generate<T>(req: AiRequest<T>): Promise<T> {
      calls.push(req as AiRequest<unknown>);
      req.onUsage?.({ model: req.model, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 });
      return req.schema.parse(answer(req as AiRequest<unknown>));
    },
  };
  return { client, calls };
}

const throwing = (e: unknown): AiClient => ({
  async generate() {
    throw e;
  },
});

/** An AiClient that fails the test if it is ever reached. */
const forbiddenClient = (): AiClient & { touched: number } => {
  const c = {
    touched: 0,
    async generate<T>(): Promise<T> {
      c.touched++;
      throw new Error("must not be called");
    },
  };
  return c;
};

const creditError = () =>
  Anthropic.APIError.generate(
    402,
    { type: "error", error: { type: "billing_error", message: "Your credit balance is too low." } },
    undefined,
    new Headers(),
  );

const legacyCreditError = () =>
  Anthropic.APIError.generate(
    400,
    { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits." } },
    undefined,
    new Headers(),
  );

async function mapWith(outline: string, ownerName: string) {
  const owner = await createUser(db, { username: ownerName });
  const p = await createProjectFor(db, owner.id, `p-${ownerName}`);
  const m = await createMapRow(db, p.id, owner.id, "AI 맵");
  const doc = new Y.Doc();
  fromOutline(doc, outline);
  await db.update(map).set({ ydoc: Buffer.from(Y.encodeStateAsUpdate(doc)) }).where(eq(map.id, m.id));
  return { owner, map: m, doc, rootId: getTree(doc).id };
}

const OUTLINE = ["- 여행", "  - 준비물", "    - 여권", "  - 숙소"].join("\n");

beforeEach(async () => {
  await setSetting(db, AI_KEYS.exhausted, null);
  await setSetting(db, AI_KEYS.cliUser, null);
  await setSetting(db, "ai.monthlyLimit", 300);
});

describe("branch functions", () => {
  it("expandBranch returns requested count and passes node path in prompt", async () => {
    const ai = fakeAi(() => ({ ideas: ["교통", "예산", "일정", "맛집", "기념품", "보험", "환전"] }));
    const ideas = await expandBranch(ai.client, { mapOutline: OUTLINE, nodePath: ["여행", "준비물"], count: 3 });
    expect(ideas).toEqual(["교통", "예산", "일정"]);
    expect(ai.calls[0].prompt).toContain("여행 > 준비물");
    expect(ai.calls[0].prompt).toContain("3");
    expect(ai.calls[0].model).toBe("claude-haiku-5-5");
    expect(ai.calls[0].effort).toBe("low");
  });

  it("expandBranch drops ideas that repeat existing children", async () => {
    const ai = fakeAi(() => ({ ideas: ["여권", " 여권 ", "지갑", "충전기"] }));
    const ideas = await expandBranch(ai.client, { mapOutline: OUTLINE, nodePath: ["여행", "준비물"], existingChildren: ["여권"] });
    expect(ideas).toEqual(["지갑", "충전기"]);
  });

  /** A branch (first outline line) with refs for organizeBranch, plus its descendants' ids in pre-order. */
  function refsOf(outline: string) {
    const doc = new Y.Doc();
    fromOutline(doc, `- 맵\n${outline.split("\n").map((l) => `  ${l}`).join("\n")}`);
    const branch = getTree(doc).children[0];
    const ids: string[] = [];
    const walk = (n: ReturnType<typeof getTree>) => n.children.forEach((c) => (ids.push(c.id), walk(c)));
    walk(branch);
    return { refs: branchRefs(branch), ids };
  }
  const SUB = ["- 준비물", "  - 여권", "  - 충전기", "  - 지갑"].join("\n");

  it("organize prompt shows refs, never node ids", async () => {
    const { refs, ids } = refsOf(SUB);
    const ai = fakeAi(() => ({ items: [{ depth: 0, ref: "n1", text: "여권" }, { depth: 0, ref: "n2", text: "충전기" }, { depth: 0, ref: "n3", text: "지갑" }] }));
    await organizeBranch(ai.client, { refs });
    expect(ai.calls[0].prompt).toContain("- 준비물\n  - [n1] 여권\n  - [n2] 충전기\n  - [n3] 지갑");
    for (const id of ids) expect(ai.calls[0].prompt).not.toContain(id);
    expect(ai.calls[0].model).toBe("claude-sonnet-5-5");
  });

  it("organizeBranch returns items with real ids, group labels and shortened labels", async () => {
    const { refs, ids } = refsOf(SUB);
    const good = fakeAi(() => ({
      items: [
        { depth: 0, text: "서류" },
        { depth: 1, ref: "n1", text: "여권" },
        { depth: 0, text: "물건", ref: null },
        { depth: 3, ref: "n2", text: "충전" }, // shortened; skipped level is clamped
        { depth: 1, ref: "n3", text: "  지갑 " }, // only spacing differs: unchanged
      ],
    }));
    expect(await organizeBranch(good.client, { refs })).toEqual([
      { depth: 0, text: "서류" },
      { depth: 1, text: "여권", id: ids[0] },
      { depth: 0, text: "물건" },
      { depth: 1, text: "충전", id: ids[1], from: "충전기" },
      { depth: 1, text: "지갑", id: ids[2] },
    ]);
  });

  it("organizeBranch rejects a dropped, duplicated or unknown ref", async () => {
    const { refs } = refsOf(SUB);
    const answers = [
      [{ depth: 0, ref: "n1", text: "여권" }, { depth: 0, ref: "n3", text: "지갑" }], // n2 dropped
      [{ depth: 0, ref: "n1", text: "여권" }, { depth: 0, ref: "n2", text: "충전기" }, { depth: 0, ref: "n3", text: "지갑" }, { depth: 0, ref: "n1", text: "여권" }],
      [{ depth: 0, ref: "n1", text: "여권" }, { depth: 0, ref: "n2", text: "충전기" }, { depth: 0, ref: "n3", text: "지갑" }, { depth: 0, ref: "n9", text: "새것" }],
      // Dropping an item by turning it into a "group label" with the same text is still a drop.
      [{ depth: 0, ref: "n1", text: "여권" }, { depth: 0, text: "충전기" }, { depth: 0, ref: "n3", text: "지갑" }],
    ];
    for (const items of answers) {
      await expect(organizeBranch(fakeAi(() => ({ items })).client, { refs })).rejects.toMatchObject({ code: "VALIDATION" });
    }
  });

  it("organizeBranch keeps the original label when the answer is empty or longer", async () => {
    const long = "가".repeat(300);
    const { refs, ids } = refsOf(`- 가지\n  - ${long}\n  - 짧음`);
    const ai = fakeAi(() => ({ items: [{ depth: 0, text: "묶음" }, { depth: 1, ref: "n1", text: "" }, { depth: 1, ref: "n2", text: "훨씬 더 긴 이름" }] }));
    expect(await organizeBranch(ai.client, { refs })).toEqual([
      { depth: 0, text: "묶음" },
      { depth: 1, text: long, id: ids[0] }, // original labels are never cut
      { depth: 1, text: "짧음", id: ids[1] },
    ]);
  });

  it("organizeBranch strips an echoed [nK] tag from the text", async () => {
    const { refs, ids } = refsOf("- 가지\n  - 아주 길고 쓸데없이 장황한 이름\n  - 짧음\n  - [n3] 진짜 이름");
    const ai = fakeAi(() => ({
      items: [
        { depth: 0, ref: "n1", text: "[n1] 짧은 이름" },
        { depth: 0, ref: "n2", text: "[n2] 짧음" },
        { depth: 0, ref: "n3", text: "[n3] 진짜 이름" }, // the user's own label starts with the tag
      ],
    }));
    expect(await organizeBranch(ai.client, { refs })).toEqual([
      { depth: 0, text: "짧은 이름", id: ids[0], from: "아주 길고 쓸데없이 장황한 이름" },
      { depth: 0, text: "짧음", id: ids[1] },
      { depth: 0, text: "[n3] 진짜 이름", id: ids[2] },
    ]);
  });

  it("organizeBranch cuts new group labels to 200 characters and drops empty ones", async () => {
    const { refs, ids } = refsOf("- 가지\n  - 하나");
    const ai = fakeAi(() => ({ items: [{ depth: 0, text: "묶".repeat(250) }, { depth: 0, text: "  " }, { depth: 1, ref: "n1", text: "하나" }] }));
    expect(await organizeBranch(ai.client, { refs })).toEqual([
      { depth: 0, text: "묶".repeat(200) },
      { depth: 1, text: "하나", id: ids[0] },
    ]);
  });

  it("organizeBranch accepts an original item whose text is empty", async () => {
    const doc = new Y.Doc();
    fromOutline(doc, "- 맵\n  - 가지\n    - 하나");
    const branch = getTree(doc).children[0];
    addChild(doc, branch.id, ""); // e.g. a collaborator still typing
    const refs = branchRefs(getTree(doc).children[0]);
    const ai = fakeAi(() => ({ items: [{ depth: 0, ref: "n1", text: "하나" }, { depth: 0, ref: "n2", text: "" }] }));
    const out = await organizeBranch(ai.client, { refs });
    expect(out.map((i) => i.text)).toEqual(["하나", ""]);
  });

  it("organizeBranch rejects an oversized branch before calling the model", async () => {
    const { refs } = refsOf(["- 큰 가지", ...Array.from({ length: 301 }, (_, i) => `  - 항목 ${i}`)].join("\n"));
    const ai = forbiddenClient();
    await expect(organizeBranch(ai, { refs })).rejects.toMatchObject({ code: "VALIDATION" });
    expect(ai.touched).toBe(0);
  });

  it("the organize schema stays CLI-compatible (no unsupported constraints)", async () => {
    const { refs } = refsOf(SUB);
    const ai = fakeAi(() => ({ items: [{ depth: 0, ref: "n1", text: "여권" }, { depth: 0, ref: "n2", text: "충전기" }, { depth: 0, ref: "n3", text: "지갑" }] }));
    await organizeBranch(ai.client, { refs });
    const args = buildCliArgs(ai.calls[0] as AiRequest<unknown>);
    const schema = args[args.indexOf("--json-schema") + 1];
    expect(JSON.parse(schema)).toMatchObject({ properties: { items: { items: { required: ["depth", "text"] } } } });
    expect(schema).not.toMatch(/maxLength|minLength|minimum|maximum|oneOf/);
  });

  const R4 = ["- 과일", "  - 사과", "  - 능금", "  - 배"].join("\n");

  it("reduce prompt shows refs, never node ids; default model is Sonnet with low effort", async () => {
    const { refs, ids } = refsOf(R4);
    const ai = fakeAi(() => ({ items: [{ depth: 0, refs: ["n1", "n2"], text: "사과" }, { depth: 0, refs: ["n3"], text: "배" }] }));
    await reduceBranch(ai.client, { refs });
    expect(ai.calls[0].prompt).toContain("- 과일\n  - [n1] 사과\n  - [n2] 능금\n  - [n3] 배");
    for (const id of ids) expect(ai.calls[0].prompt).not.toContain(id);
    expect(ai.calls[0].model).toBe("claude-sonnet-5-5");
    expect(ai.calls[0].effort).toBe("low");
    expect(ai.calls[0].feature).toBe("reduce");
  });

  it("reduceBranch returns merges with real ids; a single-ref item keeps its original label", async () => {
    const { refs, ids } = refsOf(R4);
    const ai = fakeAi(() => ({
      items: [
        { depth: 0, refs: ["n1", "n2"], text: " [n1] 사과류 " }, // echoed tag stripped
        { depth: 2, refs: ["n3"], text: "배 (바꾼 이름)" }, // skipped level clamped; rename ignored
      ],
    }));
    expect(await reduceBranch(ai.client, { refs })).toEqual([
      { depth: 0, text: "사과류", ids: [ids[0], ids[1]], from: ["사과", "능금"] },
      { depth: 1, text: "배", ids: [ids[2]], from: ["배"] },
    ]);
  });

  it("reduceBranch rejects a missing, duplicated or unknown ref and an item with no refs", async () => {
    const { refs } = refsOf(R4);
    const answers = [
      [{ depth: 0, refs: ["n1", "n2"], text: "사과" }], // n3 missing
      [{ depth: 0, refs: ["n1", "n2"], text: "사과" }, { depth: 0, refs: ["n3", "n2"], text: "배" }], // n2 twice
      [{ depth: 0, refs: ["n1", "n2", "n2"], text: "사과" }, { depth: 0, refs: ["n3"], text: "배" }], // twice in one item
      [{ depth: 0, refs: ["n1", "n2", "n3"], text: "사과" }, { depth: 0, refs: ["n9"], text: "새것" }], // unknown
      [{ depth: 0, refs: ["n1", "n2", "n3"], text: "사과" }, { depth: 0, refs: [], text: "새 묶음" }], // no refs
      [{ depth: 0, refs: ["n1", "n2", "n3"], text: "사과" }, { depth: 0, refs: [" "], text: "새 묶음" }], // blank ref
    ];
    for (const items of answers) {
      await expect(reduceBranch(fakeAi(() => ({ items })).client, { refs })).rejects.toMatchObject({ code: "VALIDATION" });
    }
  });

  it("reduceBranch falls back to the first original label when a merge's text is empty, and caps it at 200", async () => {
    const { refs } = refsOf(R4);
    const empty = fakeAi(() => ({ items: [{ depth: 0, refs: ["n1", "n2", "n3"], text: "  " }] }));
    expect((await reduceBranch(empty.client, { refs }))[0].text).toBe("사과");
    const long = fakeAi(() => ({ items: [{ depth: 0, refs: ["n1"], text: "x" }, { depth: 1, refs: ["n2", "n3"], text: "가".repeat(300) }] }));
    expect((await reduceBranch(long.client, { refs }))[1].text).toBe("가".repeat(200));
  });

  it("reduceBranch rejects an oversized branch before calling the model; its schema stays CLI-compatible", async () => {
    const big = refsOf(["- 큰 가지", ...Array.from({ length: 301 }, (_, i) => `  - 항목 ${i}`)].join("\n"));
    const none = forbiddenClient();
    await expect(reduceBranch(none, { refs: big.refs })).rejects.toMatchObject({ code: "VALIDATION" });
    expect(none.touched).toBe(0);
    const { refs } = refsOf(R4);
    const ai = fakeAi(() => ({ items: [{ depth: 0, refs: ["n1", "n2", "n3"], text: "사과" }] }));
    await reduceBranch(ai.client, { refs });
    const args = buildCliArgs(ai.calls[0] as AiRequest<unknown>);
    const schema = args[args.indexOf("--json-schema") + 1];
    expect(JSON.parse(schema)).toMatchObject({ properties: { items: { items: { required: ["depth", "text", "refs"] } } } });
    expect(schema).not.toMatch(/maxLength|minLength|minItems|minimum|maximum|oneOf/);
  });

  it("summarizeMap keeps at most 5 lines and mapToDocument returns markdown", async () => {
    const s = fakeAi(() => ({ summary: "1\n2\n\n3\n4\n5\n6\n7" }));
    expect((await summarizeMap(s.client, { mapOutline: OUTLINE })).split("\n")).toEqual(["1", "2", "3", "4", "5"]);
    const d = fakeAi(() => ({ markdown: "# 여행\n\n- 준비물" }));
    expect(await mapToDocument(d.client, { title: "여행", mapOutline: OUTLINE })).toContain("# 여행");
    expect(d.calls[0].model).toBe("claude-sonnet-5-5");
    expect(d.calls[0].effort).toBe("medium");
  });
});

describe("usage", () => {
  it("usage limit blocks after limit reached", async () => {
    const u = await createUser(db, { username: "limit_u" });
    await setSetting(db, "ai.monthlyLimit", 2);
    const now = new Date("2026-03-10T03:00:00Z");
    expect(await checkAndRecordUsage(db, u.id, now)).toEqual({ used: 1, limit: 2 });
    expect(await checkAndRecordUsage(db, u.id, now)).toEqual({ used: 2, limit: 2 });
    await expect(checkAndRecordUsage(db, u.id, now)).rejects.toMatchObject({ code: "AI_LIMIT" });
  });

  it("usage resets in new KST month", async () => {
    const u = await createUser(db, { username: "month_u" });
    await setSetting(db, "ai.monthlyLimit", 1);
    // 2026-03-31 23:30 KST is still March; 2026-03-31 15:30 UTC = 2026-04-01 00:30 KST.
    await checkAndRecordUsage(db, u.id, new Date("2026-03-31T14:30:00Z"));
    await expect(checkAndRecordUsage(db, u.id, new Date("2026-03-31T14:50:00Z"))).rejects.toMatchObject({ code: "AI_LIMIT" });
    expect(await checkAndRecordUsage(db, u.id, new Date("2026-03-31T15:30:00Z"))).toEqual({ used: 1, limit: 1 });
    const rows = await db.select().from(aiUsage).where(eq(aiUsage.userId, u.id));
    expect(rows.map((r) => r.month).sort()).toEqual(["2026-03", "2026-04"]);
  });

  it("estimates cost from the price table including cache tokens", () => {
    // Haiku 5.5: $0.10 in, $0.50 out, cache read $0.01, cache write $0.125 per MTok.
    expect(estimateCostUsd("claude-haiku-5-5", { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 })).toBeCloseTo(0.735, 6);
    expect(estimateCostUsd("claude-sonnet-5-5", { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBeCloseTo(2, 6);
    expect(estimateCostUsd("claude-opus-5-5", { inputTokens: 0, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBeCloseTo(20, 6);
  });
});

describe("runAi (routing, permissions, logging)", () => {
  it("viewer cannot call expand", async () => {
    const { map: m, rootId } = await mapWith(OUTLINE, "v_owner");
    const viewer = await createUser(db, { username: "v_viewer" });
    await db.insert(mapMember).values({ mapId: m.id, userId: viewer.id, role: "viewer" });
    const api = forbiddenClient();
    await expect(runAi({ db, api, cli: null }, viewer.id, { feature: "expand", mapId: m.id, nodeId: rootId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(api.touched).toBe(0);
    const [row] = await db.select().from(aiUsage).where(eq(aiUsage.userId, viewer.id));
    expect(row).toBeUndefined();
  });

  it("usage log records tokens and estimated cost", async () => {
    const { owner, map: m, rootId } = await mapWith(OUTLINE, "log_owner");
    const ai = fakeAi(() => ({ ideas: ["a", "b", "c", "d", "e"] }), { inputTokens: 2000, outputTokens: 400 });
    const out = await runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "expand", mapId: m.id, nodeId: rootId });
    expect(out).toEqual({ feature: "expand", ideas: ["a", "b", "c", "d", "e"].map((text) => ({ text })) });
    // The prompt is built on the server from the stored map.
    expect(ai.calls[0].prompt).toContain("준비물");
    const [log] = await db.select().from(aiCallLog).where(eq(aiCallLog.userId, owner.id));
    expect(log).toMatchObject({ feature: "expand", model: "claude-haiku-5-5", inputTokens: 2000, outputTokens: 400, via: "api" });
    expect(log.costUsdEstimate).toBeCloseTo((2000 * 0.1 + 400 * 0.5) / 1e6, 9);
    const report = await monthlyAiReport(db, new Date());
    expect(report.totalCostUsd).toBeGreaterThan(0);
    expect(report.byUser.find((r) => r.userId === owner.id)?.calls).toBe(1);
    expect(report.byFeature.find((r) => r.feature === "expand")?.calls).toBeGreaterThanOrEqual(1);
  });

  it("a billed call whose answer is rejected still counts against the quota", async () => {
    const { owner, map: m, doc } = await mapWith(OUTLINE, "billed_owner");
    const prep = getTree(doc).children[0];
    const ai = fakeAi(() => ({ items: [{ depth: 0, text: "다른 것" }] })); // drops 여권
    await expect(runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "organize", mapId: m.id, nodeId: prep.id })).rejects.toMatchObject({ code: "VALIDATION" });
    const [row] = await db.select().from(aiUsage).where(eq(aiUsage.userId, owner.id));
    expect(row.count).toBe(1);
    const logs = await db.select().from(aiCallLog).where(eq(aiCallLog.userId, owner.id));
    expect(logs).toHaveLength(1);
  });

  it("per-feature model setting is used", async () => {
    const { owner, map: m } = await mapWith(OUTLINE, "model_owner");
    await setSetting(db, "ai.model.summarize", "claude-sonnet-5-5");
    try {
      const ai = fakeAi(() => ({ summary: "요약" }));
      await runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "summarize", mapId: m.id });
      expect(ai.calls[0].model).toBe("claude-sonnet-5-5");
    } finally {
      await setSetting(db, "ai.model.summarize", null);
    }
  });

  it("exhausted error flips state and non-master gets AI_EXHAUSTED", async () => {
    const { owner, map: m, rootId } = await mapWith(OUTLINE, "ex_owner");
    const cli = forbiddenClient();
    await expect(
      runAi({ db, api: throwing(creditError()), cli }, owner.id, { feature: "expand", mapId: m.id, nodeId: rootId }),
    ).rejects.toMatchObject({ code: "AI_EXHAUSTED", message: "AI 사용량이 모두 소진되었습니다. 관리자에게 문의해 주세요" });
    const state = await getSetting<{ since: string } | null>(db, AI_KEYS.exhausted, null);
    expect(state?.since).toBeTruthy();
    // While exhausted, the API isn't even tried.
    const api = forbiddenClient();
    await expect(runAi({ db, api, cli }, owner.id, { feature: "expand", mapId: m.id, nodeId: rootId })).rejects.toMatchObject({ code: "AI_EXHAUSTED" });
    expect(api.touched).toBe(0);
    expect(cli.touched).toBe(0);
  });

  it("does not treat other API errors as exhaustion", async () => {
    const { owner, map: m, rootId } = await mapWith(OUTLINE, "other_err_owner");
    const errors = [
      Anthropic.APIError.generate(429, { type: "error", error: { type: "rate_limit_error", message: "slow down" } }, undefined, new Headers()),
      Anthropic.APIError.generate(
        429,
        { type: "error", error: { type: "rate_limit_error", message: "cap", details: { error_code: "enforced_spend_limit_reached" } } },
        undefined,
        new Headers(),
      ),
      Anthropic.APIError.generate(401, { type: "error", error: { type: "authentication_error", message: "bad key" } }, undefined, new Headers()),
      Anthropic.APIError.generate(400, { type: "error", error: { type: "invalid_request_error", message: "max_tokens: must be at most 128000" } }, undefined, new Headers()),
      Anthropic.APIError.generate(500, { type: "error", error: { type: "api_error", message: "boom" } }, undefined, new Headers()),
      Anthropic.APIError.generate(529, { type: "error", error: { type: "overloaded_error", message: "busy" } }, undefined, new Headers()),
      new Anthropic.APIConnectionError({ message: "network down" }),
    ];
    for (const e of errors) {
      expect(isCreditExhaustedError(e)).toBe(false);
      await expect(runAi({ db, api: throwing(e), cli: null }, owner.id, { feature: "expand", mapId: m.id, nodeId: rootId })).rejects.toMatchObject({ code: "AI_FAILED" });
      expect(await getSetting(db, AI_KEYS.exhausted, null)).toBeNull();
    }
    expect(isCreditExhaustedError(creditError())).toBe(true);
    // Historical shape of a low balance (controller ruling): 400 invalid_request_error naming the credit balance.
    expect(isCreditExhaustedError(legacyCreditError())).toBe(true);
    // Failed calls don't use up the monthly quota.
    const [row] = await db.select().from(aiUsage).where(eq(aiUsage.userId, owner.id));
    expect(row?.count ?? 0).toBe(0);
  });

  it("the legacy 400 credit-balance error also flips the state", async () => {
    const { owner, map: m, rootId } = await mapWith(OUTLINE, "legacy_owner");
    await expect(
      runAi({ db, api: throwing(legacyCreditError()), cli: forbiddenClient() }, owner.id, { feature: "expand", mapId: m.id, nodeId: rootId }),
    ).rejects.toMatchObject({ code: "AI_EXHAUSTED" });
    expect(await getSetting(db, AI_KEYS.exhausted, null)).not.toBeNull();
    // A 400 that only mentions credit in another context, or a 429 naming it, does not.
    const other400 = Anthropic.APIError.generate(400, { type: "error", error: { type: "invalid_request_error", message: "messages: credit field is not allowed" } }, undefined, new Headers());
    const credit429 = Anthropic.APIError.generate(429, { type: "error", error: { type: "rate_limit_error", message: "credit balance rate limit" } }, undefined, new Headers());
    expect(isCreditExhaustedError(other400)).toBe(false);
    expect(isCreditExhaustedError(credit429)).toBe(false);
  });

  it("master request goes to CLI client when exhausted", async () => {
    const { owner, map: m, rootId } = await mapWith(OUTLINE, "master_owner");
    await db.update(user).set({ role: "admin" }).where(eq(user.id, owner.id));
    await setSetting(db, AI_KEYS.cliUser, owner.id);
    const cli = fakeAi(() => ({ ideas: ["c1", "c2", "c3", "c4", "c5"] }));
    // The credit error arrives during the master's own call: retried on the CLI.
    const out = await runAi({ db, api: throwing(creditError()), cli: cli.client }, owner.id, { feature: "expand", mapId: m.id, nodeId: rootId });
    expect(out).toEqual({ feature: "expand", ideas: ["c1", "c2", "c3", "c4", "c5"].map((text) => ({ text })) });
    // Already exhausted: straight to the CLI.
    const api = forbiddenClient();
    await runAi({ db, api, cli: cli.client }, owner.id, { feature: "expand", mapId: m.id, nodeId: rootId });
    expect(api.touched).toBe(0);
    expect(cli.calls).toHaveLength(2);
    const logs = await db.select().from(aiCallLog).where(eq(aiCallLog.userId, owner.id));
    expect(logs.map((l) => l.via)).toEqual(["cli", "cli"]);
    // CLI calls aren't charged against the API credit budget.
    const report = await monthlyAiReport(db, new Date());
    expect(report.cliCalls).toBeGreaterThanOrEqual(2);
  });

  it("runAiCall is feature-agnostic: billed to the given user, same quota, exhausted and CLI rules", async () => {
    const u = await createUser(db, { username: "call_user" });
    const ok = fakeAi(() => ({ ok: true }));
    const req = { feature: "meeting_interim" as const, model: "claude-haiku-5-5", effort: "low" as const, system: "s", prompt: "p", schema: z.object({ ok: z.boolean() }) };
    expect(await runAiCall({ db, api: ok.client, cli: null }, u.id, "meeting_interim", (ai) => ai.generate(req))).toEqual({ ok: true });
    const logs = await db.select().from(aiCallLog).where(eq(aiCallLog.userId, u.id));
    expect(logs.map((l) => [l.feature, l.via])).toEqual([["meeting_interim", "api"]]);
    const [usage] = await db.select().from(aiUsage).where(eq(aiUsage.userId, u.id));
    expect(usage.count).toBe(1);
    // a non-master on a credit error: AI_EXHAUSTED, the CLI is never reached, nothing billed is refunded
    const cli = forbiddenClient();
    await expect(runAiCall({ db, api: throwing(creditError()), cli }, u.id, "meeting_interim", (ai) => ai.generate(req))).rejects.toMatchObject({ code: "AI_EXHAUSTED" });
    expect(cli.touched).toBe(0);
    await expect(runAiCall({ db, api: ok.client, cli }, u.id, "meeting_interim", (ai) => ai.generate(req))).rejects.toMatchObject({ code: "AI_EXHAUSTED" });
    expect(ok.calls).toHaveLength(1);
    // the configured master (still an admin) runs on the CLI while exhausted
    await db.update(user).set({ role: "admin" }).where(eq(user.id, u.id));
    await setSetting(db, AI_KEYS.cliUser, u.id);
    const viaCli = fakeAi(() => ({ ok: true }));
    expect(await runAiCall({ db, api: ok.client, cli: viaCli.client }, u.id, "meeting_final", (ai) => ai.generate(req))).toEqual({ ok: true });
    expect(viaCli.calls).toHaveLength(1);
    await setSetting(db, AI_KEYS.cliUser, null);
  });

  it("non-master never reaches CLI client", async () => {
    const { map: m, owner } = await mapWith(OUTLINE, "nm_owner");
    const other = await createUser(db, { username: "nm_master", role: "admin" });
    await setSetting(db, AI_KEYS.cliUser, other.id);
    const cli = forbiddenClient();
    await expect(runAi({ db, api: throwing(creditError()), cli }, owner.id, { feature: "summarize", mapId: m.id })).rejects.toMatchObject({ code: "AI_EXHAUSTED" });
    await expect(runAi({ db, api: forbiddenClient(), cli }, owner.id, { feature: "document", mapId: m.id })).rejects.toMatchObject({ code: "AI_EXHAUSTED" });
    expect(cli.touched).toBe(0);
  });

  it("a master who is no longer an administrator does not reach the CLI", async () => {
    const { owner, map: m, rootId } = await mapWith(OUTLINE, "demoted_owner");
    await setSetting(db, AI_KEYS.cliUser, owner.id); // role "user"
    await setSetting(db, AI_KEYS.exhausted, { since: new Date().toISOString() });
    const cli = forbiddenClient();
    await expect(runAi({ db, api: forbiddenClient(), cli }, owner.id, { feature: "expand", mapId: m.id, nodeId: rootId })).rejects.toMatchObject({ code: "AI_EXHAUSTED" });
    expect(cli.touched).toBe(0);
  });

  it("recheck clears exhausted state", async () => {
    await setSetting(db, AI_KEYS.exhausted, { since: new Date().toISOString() });
    expect(await recheckCredit(db, throwing(creditError()))).toEqual({ exhausted: true });
    expect(await getSetting(db, AI_KEYS.exhausted, null)).not.toBeNull();
    const ok = fakeAi(() => ({ ok: true }));
    expect(await recheckCredit(db, ok.client)).toEqual({ exhausted: false });
    expect(ok.calls[0].model).toBe("claude-haiku-5-5");
    expect(await getSetting(db, AI_KEYS.exhausted, null)).toBeNull();
    // Not exhausted: nothing is called.
    const idle = forbiddenClient();
    expect(await recheckCredit(db, idle)).toEqual({ exhausted: false });
    expect(idle.touched).toBe(0);
  });

  it("reduce runs on the node's subtree and never edits the map", async () => {
    const outline = ["- 맵", "  - 과일", "    - 사과", "    - 능금", "  - 채소"].join("\n");
    const { owner, map: m, doc } = await mapWith(outline, "red_owner");
    const fruit = getTree(doc).children[0];
    const ai = fakeAi(() => ({ items: [{ depth: 0, refs: ["n1", "n2"], text: "사과류" }] }));
    const out = await runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "reduce", mapId: m.id, nodeId: fruit.id });
    expect(out).toEqual({ feature: "reduce", items: [{ depth: 0, text: "사과류", ids: fruit.children.map((c) => c.id), from: ["사과", "능금"] }] });
    expect(ai.calls[0].prompt).not.toContain("채소");
    expect(toOutline(doc)).toBe(outline);
    const leaf = fruit.children[0];
    await expect(runAi({ db, api: forbiddenClient(), cli: null }, owner.id, { feature: "reduce", mapId: m.id, nodeId: leaf.id })).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("organize runs on the node's subtree", async () => {
    const { owner, map: m, doc } = await mapWith(OUTLINE, "org_owner");
    const prep = getTree(doc).children[0];
    const ai = fakeAi(() => ({ items: [{ depth: 0, text: "서류" }, { depth: 1, ref: "n1", text: "여권" }] }));
    const out = await runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "organize", mapId: m.id, nodeId: prep.id });
    expect(out).toEqual({ feature: "organize", items: [{ depth: 0, text: "서류" }, { depth: 1, text: "여권", id: prep.children[0].id }] });
    expect(ai.calls[0].prompt).toContain("- 준비물\n  - [n1] 여권");
    expect(ai.calls[0].prompt).not.toContain(prep.children[0].id);
    expect(ai.calls[0].prompt).not.toContain("숙소");
    expect(toOutline(doc)).toBe(OUTLINE); // the server never edits the map
  });
});

describe("Anthropic client", () => {
  function fakeSdk(response: Record<string, unknown>) {
    const seen: { beta: boolean; params: Record<string, unknown> }[] = [];
    const reply = (beta: boolean) => async (params: Record<string, unknown>) => {
      seen.push({ beta, params });
      return { model: params.model, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 }, ...response };
    };
    return { sdk: { messages: { parse: reply(false) }, beta: { messages: { parse: reply(true) } } }, seen };
  }
  const schema = z.object({ ideas: z.array(z.string()) });
  const base = { feature: "expand" as const, system: "SYS", prompt: "P", schema, effort: "low" as const };

  it("haiku uses messages.parse with a cached system prompt and no fallbacks", async () => {
    const f = fakeSdk({ stop_reason: "end_turn", parsed_output: { ideas: ["x"] } });
    const usage = vi.fn();
    const client = createAnthropicAiClient("k", { sdk: f.sdk as never });
    expect(await client.generate({ ...base, model: "claude-haiku-5-5", onUsage: usage })).toEqual({ ideas: ["x"] });
    expect(f.seen[0].beta).toBe(false);
    const p = f.seen[0].params;
    expect(p.model).toBe("claude-haiku-5-5");
    expect(p).not.toHaveProperty("fallbacks");
    expect(p).not.toHaveProperty("thinking");
    expect(p.system).toEqual([{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }]);
    expect((p.output_config as { effort: string }).effort).toBe("low");
    expect(usage).toHaveBeenCalledWith({ model: "claude-haiku-5-5", inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2 });
  });

  it("sonnet uses the beta endpoint with server-side fallback", async () => {
    const f = fakeSdk({ stop_reason: "end_turn", parsed_output: { ideas: [] } });
    await createAnthropicAiClient("k", { sdk: f.sdk as never }).generate({ ...base, model: "claude-sonnet-5-5" });
    expect(f.seen[0].beta).toBe(true);
    expect(f.seen[0].params.fallbacks).toBe("default");
    expect(f.seen[0].params.betas).toEqual(["server-side-fallback-2026-07-01"]);
  });

  it("refusal becomes a VALIDATION error", async () => {
    const f = fakeSdk({ stop_reason: "refusal", parsed_output: null });
    const err = await createAnthropicAiClient("k", { sdk: f.sdk as never }).generate({ ...base, model: "claude-haiku-5-5" }).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({ code: "VALIDATION", message: "AI가 이 요청을 처리하지 못했습니다" });
  });
});

describe("Claude CLI client", () => {
  const schema = z.object({ ideas: z.array(z.string()) });
  const req = { feature: "expand" as const, model: "claude-haiku-5-5", system: "SYS", prompt: "맵 내용 SECRET-MAP-TEXT", schema, effort: "low" as const };
  const okOut = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    structured_output: { ideas: ["a"] },
    usage: { input_tokens: 4, output_tokens: 6, cache_read_input_tokens: 7, cache_creation_input_tokens: 8 },
  });

  it("isolates the CLI and sends the prompt only on stdin", async () => {
    const seen: { exe: string; args: string[]; input: string; env: Record<string, string | undefined>; cwd: string }[] = [];
    const exec: CliExec = async (exe, args, input, o) => {
      seen.push({ exe, args, input, env: o.env, cwd: o.cwd });
      return { stdout: okOut, stderr: "", code: 0, timedOut: false };
    };
    const usage = vi.fn();
    const cli = createClaudeCliClient({ exec, exePath: "C:/x/claude.exe", workDir: TEST_CLI_DIR });
    expect(await cli.generate({ ...req, onUsage: usage })).toEqual({ ideas: ["a"] });
    const s = seen[0];
    expect(s.input).toBe(req.prompt);
    expect(s.args.join(" ")).not.toContain("SECRET-MAP-TEXT");
    for (const flag of ["-p", "--safe-mode", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]) {
      expect(s.args).toContain(flag);
    }
    expect(s.args[s.args.indexOf("--tools") + 1]).toBe("");
    expect(s.args[s.args.indexOf("--setting-sources") + 1]).toBe("");
    expect(s.args[s.args.indexOf("--output-format") + 1]).toBe("json");
    expect(s.args[s.args.indexOf("--model") + 1]).toBe("claude-haiku-5-5");
    // The CLI rejects a $schema URI (found with a real run), so the schema goes without one.
    const schemaArg = JSON.parse(s.args[s.args.indexOf("--json-schema") + 1]);
    expect(schemaArg).not.toHaveProperty("$schema");
    expect(schemaArg.required).toEqual(["ideas"]);
    expect(s.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(s.cwd).toBe(TEST_CLI_DIR);
    expect(usage).toHaveBeenCalledWith({ model: "claude-haiku-5-5", inputTokens: 4, outputTokens: 6, cacheReadTokens: 7, cacheWriteTokens: 8 });
  });

  it("never forwards API credentials and keeps a minimal environment", () => {
    const env = cliEnv({ ANTHROPIC_API_KEY: "sk-secret", ANTHROPIC_AUTH_TOKEN: "t", DATABASE_URL: "postgres://x", USERPROFILE: "C:/Users/u", PATH: "C:/evil" });
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.USERPROFILE).toBe("C:/Users/u");
    expect(env.PATH).not.toContain("evil");
  });

  it("rejects models outside the price table before spawning", () => {
    expect(() => buildCliArgs({ ...req, model: "claude-x --dangerously-skip-permissions" })).toThrow();
  });

  it("runs one request at a time and survives a failed one", async () => {
    let running = 0;
    let max = 0;
    let n = 0;
    const exec: CliExec = async () => {
      running++;
      max = Math.max(max, running);
      await new Promise((r) => setTimeout(r, 10));
      running--;
      n++;
      if (n === 1) return { stdout: "", stderr: "boom", code: 1, timedOut: false };
      if (n === 2) return { stdout: JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true }), stderr: "", code: 0, timedOut: false };
      if (n === 3) return { stdout: "", stderr: "", code: null, timedOut: true };
      return { stdout: okOut, stderr: "", code: 0, timedOut: false };
    };
    const cli = createClaudeCliClient({ exec, exePath: "claude.exe", workDir: TEST_CLI_DIR });
    const results = await Promise.allSettled([cli.generate(req), cli.generate(req), cli.generate(req), cli.generate(req)]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected", "rejected", "fulfilled"]);
    expect(max).toBe(1);
  });
});

describe("가지 정리 on long text (split)", () => {
  const LONG = "회의에서 내년 예산을 확정했다. 일정은 다음 주로 미뤘다.\n담당자는 김 대리로 정했다.";
  const items = (n: number) => Array.from({ length: n }, (_, i) => ({ depth: 0, text: `항목 ${i + 1}` }));

  it("splitBranch sends the raw text and returns title, items and the exact original", async () => {
    const ai = fakeAi(() => ({ title: "회의 결정", items: [{ depth: 0, text: "예산 확정" }, { depth: 3, text: "세부" }, { depth: 0, text: "일정 연기" }] }));
    const out = await splitBranch(ai.client, { text: LONG, nodePath: ["맵", LONG] });
    expect(out).toEqual({
      feature: "organize",
      mode: "split",
      title: "회의 결정",
      from: LONG,
      items: [{ depth: 0, text: "예산 확정" }, { depth: 1, text: "세부" }, { depth: 0, text: "일정 연기" }],
    });
    expect(ai.calls[0]).toMatchObject({ feature: "organize", model: "claude-sonnet-5-5", effort: "low", system: SPLIT_SYSTEM_PROMPT });
    expect(ai.calls[0].prompt).toContain(LONG);
  });

  it("splitBranch rejects 31 items or none, and cuts the title to 30 characters", async () => {
    await expect(splitBranch(fakeAi(() => ({ title: "t", items: items(31) })).client, { text: LONG, nodePath: [] })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(splitBranch(fakeAi(() => ({ title: "t", items: [{ depth: 0, text: " " }] })).client, { text: LONG, nodePath: [] })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(splitBranch(fakeAi(() => ({ title: " ", items: items(2) })).client, { text: LONG, nodePath: [] })).rejects.toMatchObject({ code: "VALIDATION" });
    const ok = await splitBranch(fakeAi(() => ({ title: "가".repeat(40), items: items(30) })).client, { text: LONG, nodePath: [] });
    expect(ok.title).toBe("가".repeat(30));
    expect(ok.items).toHaveLength(30);
  });

  it("the split schema stays CLI-compatible (no unsupported constraints)", async () => {
    const ai = fakeAi(() => ({ title: "t", items: items(2) }));
    await splitBranch(ai.client, { text: LONG, nodePath: [] });
    const args = buildCliArgs(ai.calls[0] as AiRequest<unknown>);
    const schema = args[args.indexOf("--json-schema") + 1];
    expect(schema).not.toMatch(/maxLength|minLength|minimum|maximum|maxItems|minItems|oneOf/);
  });

  it("runAi organize on a long node uses the split prompt, even without children, and logs as organize", async () => {
    const { owner, map: m, doc } = await mapWith(["- 맵", "  - 긴 글 자리"].join("\n"), "split_owner");
    const node = getTree(doc).children[0];
    const { updateNode } = await import("@/lib/mindmap/doc");
    updateNode(doc, node.id, { text: LONG });
    await db.update(map).set({ ydoc: Buffer.from(Y.encodeStateAsUpdate(doc)) }).where(eq(map.id, m.id));
    const fake = createFakeAiClient();
    const seen: AiRequest<unknown>[] = [];
    const spy: AiClient = { generate: (req) => (seen.push(req as AiRequest<unknown>), fake.generate(req)) };
    const out = await runAi({ db, api: spy, cli: null }, owner.id, { feature: "organize", mapId: m.id, nodeId: node.id });
    expect(seen[0].system).toBe(SPLIT_SYSTEM_PROMPT);
    expect(out).toMatchObject({ feature: "organize", mode: "split", from: LONG });
    if (!("mode" in out)) throw new Error("expected a split result");
    expect(out.title.length).toBeLessThanOrEqual(30);
    expect(out.items.length).toBeGreaterThan(1);
    const logs = await db.select().from(aiCallLog).where(eq(aiCallLog.userId, owner.id));
    expect(logs.map((l) => l.feature)).toEqual(["organize"]);
  });

  it("runAi organize on a short node keeps the old organize result", async () => {
    const { owner, map: m, doc } = await mapWith(OUTLINE, "split_short_owner");
    const prep = getTree(doc).children[0];
    const ai = fakeAi(() => ({ items: [{ depth: 0, ref: "n1", text: "여권" }] }));
    const out = await runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "organize", mapId: m.id, nodeId: prep.id });
    expect(out).toEqual({ feature: "organize", items: [{ depth: 0, text: "여권", id: prep.children[0].id }] });
  });
});

describe("AI 정리하기 on a meeting map (W-from-meeting)", () => {
  const saved = { on: process.env.MEETINGS_ENABLED, fake: process.env.STT_FAKE };
  beforeEach(() => {
    process.env.MEETINGS_ENABLED = "1";
    delete process.env.STT_FAKE;
  });
  afterEach(() => {
    for (const [k, v] of [["MEETINGS_ENABLED", saved.on], ["STT_FAKE", saved.fake]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const MEETING_OUTLINE = ["- 회의: 주간", "  - 예산", "    - 삼백만 원", "    - 다음 달 집행", "  - 일정"].join("\n");

  /**
   * A meeting map: 예산 [60 s, 120 s] with 삼백만 원 [60 s, 70 s] and 다음 달 집행 [100 s, 120 s]; 일정 [300 s, 320 s].
   * Segments at 10 s (outside), 50 s (inside the ±15 s pad), 65 s, 110 s and 200 s (outside). Speaker 0 = 김철수.
   */
  async function meetingMap(name: string, o: { finals?: boolean; linkMeeting?: boolean; tag?: string } = {}) {
    const { owner, map: m, doc } = await mapWith(MEETING_OUTLINE, name);
    const root = getTree(doc);
    const budget = root.children[0];
    const [won, next] = budget.children;
    const schedule = root.children[1];
    const nodes = doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;
    const span = (id: string, startMs: number, endMs: number) => nodes.get(id)!.set(SPAN_KEY, { startMs, endMs });
    span(budget.id, 60_000, 120_000);
    span(won.id, 60_000, 70_000);
    span(next.id, 100_000, 120_000);
    span(schedule.id, 300_000, 320_000);
    await db.update(map).set({ ydoc: Buffer.from(Y.encodeStateAsUpdate(doc)) }).where(eq(map.id, m.id));
    if (o.linkMeeting === false) return { owner, map: m, doc, budget, won, next, schedule, meetingId: null };
    const [mt] = await db
      .insert(meeting)
      .values({ projectId: m.projectId, createdBy: owner.id, title: "주간", source: "live", limitSec: 3600, status: "done", mapId: m.id })
      .returning();
    const [kim] = await db.insert(meetingAttendee).values({ meetingId: mt.id, name: "김철수" }).returning();
    await db.update(meeting).set({ speakerMap: { "0": kim.id } }).where(eq(meeting.id, mt.id));
    const live = o.finals === false;
    const segs: [number, number, string, number][] = [
      [10_000, 15_000, "너무 이른 말", 0],
      [50_000, 58_000, "안쪽 앞 말", 0],
      [65_000, 69_000, "예산은 삼백만 원", 0],
      [110_000, 118_000, "다음 달 집행", 1],
      [200_000, 205_000, "한참 뒤 말", 1],
    ];
    await db.insert(meetingSegment).values(
      segs.map(([startMs, endMs, text, speaker], seq) => ({
        meetingId: mt.id, kind: (live ? "live" : "final") as "live" | "final", seq, startMs, endMs, text: `${o.tag ?? ""}${text}`, speaker: live ? null : speaker,
      })),
    );
    return { owner, map: m, doc, budget, won, next, schedule, meetingId: mt.id };
  }

  /** Answers 가지 정리 with every ref of the prompt, in order, under one group label. */
  const echo = () =>
    fakeAi((req) => {
      const refs = [...req.prompt.matchAll(/- \[(n\d+)\] /g)].map((x) => x[1]);
      return { items: [{ depth: 0, text: "묶음" }, ...refs.map((ref) => ({ depth: 1, ref, text: "x".repeat(99) }))] };
    });

  it("organize on a meeting map sends the branch's transcript span", async () => {
    const { owner, map: m, budget } = await meetingMap("mtg_span");
    const ai = echo();
    const out = await runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "organize", mapId: m.id, nodeId: budget.id });
    const req = ai.calls[0];
    expect(req.system).toBe(ORGANIZE_MEETING_SYSTEM);
    expect(req.system).toContain("사람이 고친 글이 맞다; 받아쓰기는 맥락으로만 쓴다");
    expect(req.feature).toBe("organize");
    expect(req.model).toBe("claude-sonnet-5-5");
    expect(req.prompt).toContain("<transcript>");
    expect(req.prompt).toContain("[00:50 김철수] 안쪽 앞 말");
    expect(req.prompt).toContain("[01:05 김철수] 예산은 삼백만 원");
    expect(req.prompt).toContain("[01:50 화자2] 다음 달 집행");
    expect(req.prompt).not.toContain("너무 이른 말");
    expect(req.prompt).not.toContain("한참 뒤 말");
    expect(req.prompt).toContain("(방금 고친 가지)");
    // the marker never enters the outline the refs are checked against
    expect(req.prompt).toContain("<map>\n- 예산\n  - [n1] 삼백만 원\n  - [n2] 다음 달 집행\n</map>");
    expect(out).toMatchObject({ feature: "organize", targetId: budget.id });
    // billed to the user who pressed it, logged as organize
    const logs = await db.select().from(aiCallLog).where(eq(aiCallLog.userId, owner.id));
    expect(logs.map((l) => l.feature)).toEqual(["organize"]);
  });

  it("a live transcript is used when there is no final one", async () => {
    const { owner, map: m, budget } = await meetingMap("mtg_live", { finals: false });
    const ai = echo();
    await runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "organize", mapId: m.id, nodeId: budget.id });
    expect(ai.calls[0].prompt).toContain("[01:05] 예산은 삼백만 원");
    expect(ai.calls[0].prompt).not.toContain("너무 이른 말");
  });

  it("leaf without children organizes its parent and returns targetId", async () => {
    const { owner, map: m, budget, won, next } = await meetingMap("mtg_leaf");
    const ai = echo();
    const out = await runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "organize", mapId: m.id, nodeId: won.id });
    expect(out).toEqual({
      feature: "organize",
      targetId: budget.id,
      items: [{ depth: 0, text: "묶음" }, { depth: 1, text: "삼백만 원", id: won.id }, { depth: 1, text: "다음 달 집행", id: next.id }],
    });
    const p = ai.calls[0].prompt;
    expect(p).toContain("<map>\n- 예산\n  - [n1] 삼백만 원");
    expect(p).toMatch(/\[n1\][^\n]*\(방금 고친 가지\)/);
    expect(p).toContain("[01:05 김철수] 예산은 삼백만 원");
  });

  it("no transcript for a user without meeting view access", async () => {
    const { map: m, budget, won } = await meetingMap("mtg_noaccess");
    // invited to the map alone (not a project member)
    const guest = await createUser(db, { username: "mtg_guest" });
    await db.insert(mapMember).values({ mapId: m.id, userId: guest.id, role: "editor" });
    const ai = echo();
    const out = await runAi({ db, api: ai.client, cli: null }, guest.id, { feature: "organize", mapId: m.id, nodeId: budget.id });
    expect(ai.calls[0].system).toBe(SYSTEM_PROMPTS.organize);
    expect(ai.calls[0].prompt).not.toContain("<transcript>");
    expect(ai.calls[0].prompt).not.toContain("예산은 삼백만 원");
    expect(out).not.toHaveProperty("targetId");
    // and a leaf is not retargeted: the old rule stands
    await expect(runAi({ db, api: forbiddenClient(), cli: null }, guest.id, { feature: "organize", mapId: m.id, nodeId: won.id }))
      .rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("no transcript when meetings are disabled", async () => {
    const { owner, map: m, budget, won } = await meetingMap("mtg_dark");
    delete process.env.MEETINGS_ENABLED;
    const ai = echo();
    const out = await runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "organize", mapId: m.id, nodeId: budget.id });
    expect(ai.calls[0].system).toBe(SYSTEM_PROMPTS.organize);
    expect(ai.calls[0].prompt).not.toContain("<transcript>");
    expect(out).not.toHaveProperty("targetId");
    await expect(runAi({ db, api: forbiddenClient(), cli: null }, owner.id, { feature: "organize", mapId: m.id, nodeId: won.id }))
      .rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("no transcript for a deleted meeting or a branch without spans", async () => {
    const { owner, map: m, budget, meetingId, doc } = await meetingMap("mtg_deleted");
    // a human branch with no meetingSpan anywhere in it
    const human = addChild(doc, getTree(doc).id, "사람 가지");
    addChild(doc, human, "사람 하위");
    await db.update(map).set({ ydoc: Buffer.from(Y.encodeStateAsUpdate(doc)) }).where(eq(map.id, m.id));
    const ai = echo();
    await runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "organize", mapId: m.id, nodeId: human });
    expect(ai.calls[0].prompt).not.toContain("<transcript>");
    await db.update(meeting).set({ deletedAt: new Date() }).where(eq(meeting.id, meetingId!));
    await runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "organize", mapId: m.id, nodeId: budget.id });
    expect(ai.calls[1].prompt).not.toContain("<transcript>");
  });

  it("a long node on a meeting map is split with the meeting prompt", async () => {
    const { owner, map: m, doc, won } = await meetingMap("mtg_split");
    const { updateNode } = await import("@/lib/mindmap/doc");
    const long = "예산은 삼백만 원으로 정했다.\n집행은 다음 달부터 한다.";
    updateNode(doc, won.id, { text: long });
    await db.update(map).set({ ydoc: Buffer.from(Y.encodeStateAsUpdate(doc)) }).where(eq(map.id, m.id));
    const fake = createFakeAiClient();
    const seen: AiRequest<unknown>[] = [];
    const spy: AiClient = { generate: (req) => (seen.push(req as AiRequest<unknown>), fake.generate(req)) };
    const out = await runAi({ db, api: spy, cli: null }, owner.id, { feature: "organize", mapId: m.id, nodeId: won.id });
    expect(seen[0].system).toBe(SPLIT_MEETING_SYSTEM);
    expect(seen[0].prompt).toContain("[01:05 김철수] 예산은 삼백만 원");
    expect(seen[0].prompt).toContain("(방금 고친 가지)");
    expect(out).toMatchObject({ feature: "organize", mode: "split", from: long, targetId: won.id });
  });

  it("the transcript is capped and keeps the lines nearest the edited node", async () => {
    const { owner, map: m, won, meetingId } = await meetingMap("mtg_cap");
    // 40 lines of ~300 characters inside 예산's span (60..120 s), far over the 6,000-character cap
    await db.insert(meetingSegment).values(
      Array.from({ length: 40 }, (_, k) => ({
        meetingId: meetingId!, kind: "final" as const, seq: 100 + k, startMs: 60_000 + k * 1_500, endMs: 60_000 + k * 1_500 + 1_000,
        text: `긴줄${String(k).padStart(2, "0")} ${"가".repeat(290)}`, speaker: 0,
      })),
    );
    const ai = echo();
    // the leaf 삼백만 원 (60..70 s) organizes 예산; the lines kept are the ones nearest the leaf
    await runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "organize", mapId: m.id, nodeId: won.id });
    const t = /<transcript>\n([\s\S]*?)\n<\/transcript>/.exec(ai.calls[0].prompt)![1];
    expect(t.length).toBeLessThanOrEqual(6_000);
    expect(t).toContain("긴줄00");
    expect(t).not.toContain("긴줄39");
    // chronological order is kept
    const times = [...t.matchAll(/^\[(\d\d):(\d\d)/gm)].map((x) => Number(x[1]) * 60 + Number(x[2]));
    expect([...times].sort((a, b) => a - b)).toEqual(times);
  });

  it("a short leaf directly under the root gets no meeting context (ruling 6)", async () => {
    const { owner, map: m, schedule } = await meetingMap("mtg_rootleaf");
    // 일정 is a short childless leaf under the root: no fallback to the root, so the plain rule stands
    await expect(runAi({ db, api: forbiddenClient(), cli: null }, owner.id, { feature: "organize", mapId: m.id, nodeId: schedule.id }))
      .rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("a short leaf under a long-text parent gets no meeting context (ruling 7)", async () => {
    const { owner, map: m, doc, budget, won } = await meetingMap("mtg_longparent");
    const { updateNode } = await import("@/lib/mindmap/doc");
    updateNode(doc, budget.id, { text: "예산 논의\n두 줄로 된 긴 글" });
    await db.update(map).set({ ydoc: Buffer.from(Y.encodeStateAsUpdate(doc)) }).where(eq(map.id, m.id));
    await expect(runAi({ db, api: forbiddenClient(), cli: null }, owner.id, { feature: "organize", mapId: m.id, nodeId: won.id }))
      .rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("a branch copied into another meeting's map gets only that meeting's transcript", async () => {
    // the same spans on both maps: the meeting is found by the map W runs on, never by the spans
    await meetingMap("mtg_copy_a", { tag: "A:" });
    const { owner, map: m, budget } = await meetingMap("mtg_copy_b", { tag: "B:" });
    const ai = echo();
    await runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "organize", mapId: m.id, nodeId: budget.id });
    expect(ai.calls[0].prompt).toContain("B:안쪽 앞 말");
    expect(ai.calls[0].prompt).not.toContain("A:");
  });

  it("an oversized transcript line is skipped, the nearer short lines are still kept (M-2)", async () => {
    const { owner, map: m, won, meetingId } = await meetingMap("mtg_bigline");
    await db.insert(meetingSegment).values({
      meetingId: meetingId!, kind: "final", seq: 99, startMs: 61_000, endMs: 62_000, text: `거대한줄 ${"나".repeat(7_000)}`, speaker: 0,
    });
    const ai = echo();
    await runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "organize", mapId: m.id, nodeId: won.id });
    const p = ai.calls[0].prompt;
    expect(p).not.toContain("거대한줄");
    expect(p).toContain("[01:05 김철수] 예산은 삼백만 원");
    expect(p).toContain("[00:50 김철수] 안쪽 앞 말");
  });

  it("plain map organize is unchanged", async () => {
    // same tree and spans, but no meeting links this map
    const { owner, map: m, budget, won } = await meetingMap("mtg_plain", { linkMeeting: false });
    const ai = echo();
    const out = await runAi({ db, api: ai.client, cli: null }, owner.id, { feature: "organize", mapId: m.id, nodeId: budget.id });
    expect(ai.calls[0].system).toBe(SYSTEM_PROMPTS.organize);
    expect(ai.calls[0].prompt).toBe("<map>\n- 예산\n  - [n1] 삼백만 원\n  - [n2] 다음 달 집행\n</map>\n\nReorganize the children of the first line.");
    expect(out).not.toHaveProperty("targetId");
    await expect(runAi({ db, api: forbiddenClient(), cli: null }, owner.id, { feature: "organize", mapId: m.id, nodeId: won.id }))
      .rejects.toMatchObject({ code: "VALIDATION" });
  });
});
