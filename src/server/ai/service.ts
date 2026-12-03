import * as Y from "yjs";
import { z } from "zod";
import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { map, user } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { can, getMapAccess } from "@/server/authz/permissions";
import { getRuntime, type CollabHandle } from "@/server/runtime";
import { AI_BUDGET_KEY, AI_EXHAUSTED_KEY, getSetting, setSetting } from "@/server/services/settings";
import { currentState } from "@/server/services/versions";
import { getTree, type TreeNode } from "@/lib/mindmap/doc";
import { meetingContextFor } from "@/server/meetings/context";
import { findInTree, treeToOutline } from "@/lib/mindmap/outline";
import { isCreditExhaustedError, type AiClient, type AiFeature, type AiRequest, type AiSearchRequest, type AiUsage } from "./client";
import {
  DEFAULT_MODELS,
  expandBranch,
  ideaCount,
  mapToDocument,
  organizeBranch,
  reduceBranch,
  searchExpandBranch,
  SEARCH_MODELS,
  splitBranch,
  summarizeMap,
  wantsSearch,
  type BranchFeature,
  type SplitOutput,
} from "./branch";
import { isLongText } from "@/lib/mindmap/editRules";
import { branchRefs } from "./refs";
import type { ExpandIdea, OrganizeItem, ReduceItem } from "@/lib/mindmap/aiApply";
import type { SearchCategory } from "@/lib/mindmap/searchCategory";
import { checkAndRecordUsage, isSelectableModel, logAiCall, refundUsage } from "./usage";
import { bundleFor, requireFeature, type FeatureBundle } from "@/server/authz/features";

export const AI_KEYS = {
  /** `{ since: ISO string }` while the API account is out of credit; absent otherwise. */
  exhausted: AI_EXHAUSTED_KEY,
  /** The one user (the master) whose requests may run on this PC's `claude` CLI while exhausted. */
  cliUser: "ai.cliFallbackUserId",
  budget: AI_BUDGET_KEY,
  model: (f: BranchFeature) => `ai.model.${f}`,
} as const;
export { AI_BUDGET_DEFAULT } from "@/server/services/settings";
export const EXHAUSTED_MESSAGE = "AI 사용량이 모두 소진되었습니다. 관리자에게 문의해 주세요";
const FAILED_MESSAGE = "AI 요청을 처리하지 못했어요. 잠시 후 다시 시도해 주세요";
/** Keeps prompts far below Haiku's 100K-token price step (rejected, never truncated). */
export const MAX_OUTLINE_CHARS = 40_000;

export type AiInput =
  /** `category` is used only when the node asks for a web search (absent = all). */
  | { feature: "expand"; mapId: string; nodeId: string; count?: number; category?: SearchCategory }
  | { feature: "organize"; mapId: string; nodeId: string }
  | { feature: "reduce"; mapId: string; nodeId: string }
  | { feature: "summarize"; mapId: string }
  | { feature: "document"; mapId: string };

export type AiOutput =
  /**
   * `search`: the ideas came from a web search (a `link` is a source seen in its results);
   * `category` and `requested` (ideas asked for) are set with it.
   */
  | { feature: "expand"; ideas: ExpandIdea[]; search?: true; category?: SearchCategory; requested?: number }
  /**
   * The branch's new children with real node ids (see `OrganizeItem`). `targetId` only on a meeting-map W: the node
   * they belong to (the selected node, or its parent for a short leaf); the editor applies to `targetId ?? nodeId`.
   */
  | { feature: "organize"; items: OrganizeItem[]; targetId?: string }
  /** Organize on a long node (spec 2.6): a short title and new sub-branches (see `applySplit`). */
  | SplitOutput
  /** The branch's new children; an item with several ids is a merge (see `ReduceItem`). */
  | { feature: "reduce"; items: ReduceItem[] }
  | { feature: "summarize"; summary: string }
  | { feature: "document"; markdown: string };

export interface AiDeps {
  db: DB;
  /** Anthropic API client; null when no API key is configured. */
  api: AiClient | null;
  /** This PC's `claude` CLI (master-only fallback); null when unavailable. */
  cli: AiClient | null;
  collab?: CollabHandle | null;
  now?: () => Date;
}

export async function getExhausted(db: DB): Promise<{ since: string } | null> {
  return getSetting<{ since: string } | null>(db, AI_KEYS.exhausted, null);
}

export async function modelFor(db: DB, f: BranchFeature): Promise<string> {
  const m = await getSetting<unknown>(db, AI_KEYS.model(f), null);
  if (f === "search") return typeof m === "string" && SEARCH_MODELS.includes(m) ? m : DEFAULT_MODELS.search;
  return isSelectableModel(m) ? m : DEFAULT_MODELS[f];
}

/** Wraps a client so every call it makes is written to `ai_call_log`. */
function logged(db: DB, client: AiClient, userId: string | null, via: "api" | "cli", onBilled?: () => void): AiClient {
  async function withLog<R, Q extends AiRequest<unknown>>(req: Q, call: (r: Q) => Promise<R>): Promise<R> {
    const pending: Promise<void>[] = [];
    const onUsage = (u: AiUsage) => {
      onBilled?.();
      pending.push(logAiCall(db, { userId, feature: req.feature, via, requestedModel: req.model, usage: u }).catch((e) => console.error("ai log", e)));
      req.onUsage?.(u);
    };
    try {
      return await call({ ...req, onUsage });
    } finally {
      await Promise.all(pending);
    }
  }
  const search = client.search?.bind(client);
  return {
    generate: <T>(req: AiRequest<T>) => withLog(req, (r) => client.generate(r)),
    // Only a client that can search gets a search method (the CLI has none).
    ...(search ? { search: <T>(req: AiSearchRequest<T>) => withLog(req, (r) => search(r)) } : {}),
  };
}

async function loadTree(deps: AiDeps, mapId: string) {
  const state = await currentState(deps.db, deps.collab === undefined ? getRuntime().collab : deps.collab, mapId);
  if (!state) throw new AppError("NOT_FOUND", "맵 내용이 없습니다");
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const tree = getTree(doc);
  const [m] = await deps.db.select({ title: map.title }).from(map).where(eq(map.id, mapId)).limit(1);
  return { tree, title: m?.title ?? "" };
}

function capped(outline: string): string {
  if (outline.length > MAX_OUTLINE_CHARS) throw new AppError("VALIDATION", "맵이 너무 커서 AI로 정리할 수 없어요");
  return outline;
}

/**
 * 가지 정리 with the meeting transcript: on `ctx.targetId` (the selected node, or its parent for a short leaf), split
 * when its text is long. Same feature, model and quota as plain organize; the output carries `targetId`.
 */
async function organizeWithMeeting(
  ai: AiClient,
  tree: TreeNode,
  ctx: { targetId: string; transcript: string; editedId: string },
  model: string,
): Promise<AiOutput> {
  const target = findInTree(tree, ctx.targetId);
  if (!target) throw new AppError("NOT_FOUND", "노드를 찾을 수 없습니다");
  const oneLine = (t: string) => t.replace(/\s+/g, " ").trim();
  if (isLongText(target.node.text)) {
    const meeting = { transcript: ctx.transcript, edited: "the long text" };
    return { ...(await splitBranch(ai, { text: target.node.text, nodePath: target.path, model, meeting })), targetId: ctx.targetId };
  }
  if (!target.node.children.length) throw new AppError("VALIDATION", "하위 가지가 있어야 해요");
  const refs = branchRefs(target.node);
  capped(refs.outline);
  const ref = refs.refs.find((r) => refs.get(r)?.id === ctx.editedId);
  // the mark sits outside the outline, so it never becomes part of an item's text
  const edited = ref ? `[${ref}] ${refs.get(ref)!.text}` : `${oneLine(target.node.text)} (the first line)`;
  const items = await organizeBranch(ai, { refs, model, meeting: { transcript: ctx.transcript, edited } });
  return { feature: "organize", items, targetId: ctx.targetId };
}

type LoadedTree = Awaited<ReturnType<typeof loadTree>>;

async function execute(ai: AiClient, deps: AiDeps, userId: string, input: AiInput, pre: LoadedTree | null): Promise<AiOutput> {
  const { tree, title } = pre ?? (await loadTree(deps, input.mapId));
  const model = await modelFor(deps.db, input.feature);
  if (input.feature === "expand" || input.feature === "organize" || input.feature === "reduce") {
    const found = findInTree(tree, input.nodeId);
    if (!found) throw new AppError("NOT_FOUND", "노드를 찾을 수 없습니다");
    if (input.feature === "expand") {
      // Decided from the stored node text, never from a client flag.
      if (wantsSearch(found.node.text)) {
        // runAi decided the bundle from `pre`; without it (the state appeared only now) check here (refunded on throw)
        if (!pre) await requireFeature(deps.db, userId, "search");
        // Privacy: only the node's path, its siblings and its children go out (no map outline).
        const parent = found.node.parentId ? findInTree(tree, found.node.parentId)?.node : undefined;
        const ideas = await searchExpandBranch(ai, {
          nodePath: found.path,
          siblings: (parent?.children ?? []).filter((c) => c.id !== found.node.id).map((c) => c.text),
          children: found.node.children.map((c) => c.text),
          count: input.count,
          model: await modelFor(deps.db, "search"),
          now: (deps.now ?? (() => new Date()))(),
          category: input.category ?? "all",
        });
        return { feature: "expand", ideas, search: true, category: input.category ?? "all", requested: ideaCount(input.count) };
      }
      const ideas = await expandBranch(ai, {
        mapOutline: capped(treeToOutline(tree)),
        nodePath: found.path,
        count: input.count,
        existingChildren: found.node.children.map((c) => c.text),
        model,
      });
      return { feature: "expand", ideas: ideas.map((text) => ({ text })) };
    }
    // 가지 정리 on a meeting-map node (Task 7c): the server reads the branch's transcript span from the doc it
    // loaded and checks meeting access; null = plain organize, unchanged (old target, old errors).
    if (input.feature === "organize") {
      const ctx = await meetingContextFor(deps.db, userId, input.mapId, tree, input.nodeId);
      if (ctx) return await organizeWithMeeting(ai, tree, ctx, model);
    }
    // 가지 정리 on long text splits it into sub-branches (decided from the stored text, never
    // from a client flag); the node's children, if any, are not sent.
    if (input.feature === "organize" && isLongText(found.node.text)) {
      return await splitBranch(ai, { text: found.node.text, nodePath: found.path, model });
    }
    if (!found.node.children.length) throw new AppError("VALIDATION", "하위 가지가 있어야 해요");
    const refs = branchRefs(found.node);
    capped(refs.outline);
    if (input.feature === "reduce") return { feature: "reduce", items: await reduceBranch(ai, { refs, model }) };
    return { feature: "organize", items: await organizeBranch(ai, { refs, model }) };
  }
  const mapOutline = capped(treeToOutline(tree));
  if (input.feature === "summarize") return { feature: "summarize", summary: await summarizeMap(ai, { mapOutline, model }) };
  return { feature: "document", markdown: await mapToDocument(ai, { title, mapOutline, model }) };
}

/**
 * Runs one AI feature for `userId` (always the session user). Order: permission, then
 * runAiCall (credit state, monthly quota, call, log).
 */
export async function runAi(deps: AiDeps, userId: string, input: AiInput): Promise<AiOutput> {
  const access = await getMapAccess(deps.db, userId, input.mapId);
  if (!access) throw new AppError("NOT_FOUND", "맵을 찾을 수 없습니다");
  if (!can(access, "edit")) throw new AppError("FORBIDDEN", "편집 권한이 있어야 AI를 쓸 수 있어요");
  // An expand on a node asking for a web search needs the `search` bundle (no silent fallback to a plain expand). It is
  // decided here, before any quota is used, from the tree that execute then uses, so an edit in between cannot flip it.
  // A missing map state or node is left for execute to report as before.
  let pre: LoadedTree | null = null;
  let bundle: FeatureBundle = bundleFor(input.feature);
  if (input.feature === "expand") {
    pre = await loadTree(deps, input.mapId).catch(() => null);
    const found = pre ? findInTree(pre.tree, input.nodeId) : null;
    if (found && wantsSearch(found.node.text)) bundle = bundleFor("search");
  }
  return runAiCall(deps, userId, input.feature, (ai) => execute(ai, deps, userId, input, pre), { bundle });
}

/** The CLI master must still be an active, unbanned administrator (checked on every request). */
async function isActiveAdmin(db: DB, userId: string): Promise<boolean> {
  const [u] = await db
    .select({ role: user.role, status: user.status, banned: user.banned })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  return !!u && u.role === "admin" && u.status === "active" && !u.banned;
}

/**
 * Feature-agnostic AI call billed to `userId` (no map permission check: callers do their own).
 * Order: the billed user's feature bundle (`opts.bundle`, else bundleFor(feature); FEATURE_OFF before any quota is
 * used), credit state, monthly quota, `request`, log. The CLI is used only for the
 * configured master while the API is out of credit; nobody else's request ever reaches it.
 *
 * `request` gets a logging client and may run more than once: when the API answers that the
 * credit is gone, it runs again on the master's CLI. So it must not write anything (maps,
 * rows) itself; callers apply the result after this returns.
 */
export async function runAiCall<R>(
  deps: AiDeps,
  userId: string,
  feature: AiFeature,
  request: (ai: AiClient) => Promise<R>,
  opts: { bundle?: FeatureBundle } = {},
): Promise<R> {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  await requireFeature(db, userId, opts.bundle ?? bundleFor(feature));
  const cliUser = await getSetting<string | null>(db, AI_KEYS.cliUser, null);
  const isMaster = !!cliUser && cliUser === userId && !!deps.cli && (await isActiveAdmin(db, userId));
  const exhausted = await getExhausted(db);
  if (exhausted && !isMaster) throw new AppError("AI_EXHAUSTED", EXHAUSTED_MESSAGE);
  if (!exhausted && !deps.api) throw new AppError("AI_UNAVAILABLE", "AI가 아직 설정되지 않았어요. 관리자에게 문의해 주세요");

  await checkAndRecordUsage(db, userId, now());
  // A request that reached a model counts against the quota even if its answer is then
  // rejected (refusal, failed check); only requests that cost nothing are given back.
  let billed = false;
  const markBilled = () => {
    billed = true;
  };
  try {
    if (exhausted) return await request(logged(db, deps.cli!, userId, "cli", markBilled));
    try {
      return await request(logged(db, deps.api!, userId, "api", markBilled));
    } catch (e) {
      if (!isCreditExhaustedError(e)) throw e;
      await setSetting(db, AI_KEYS.exhausted, { since: now().toISOString() });
      if (!isMaster) throw new AppError("AI_EXHAUSTED", EXHAUSTED_MESSAGE);
      return await request(logged(db, deps.cli!, userId, "cli", markBilled));
    }
  } catch (e) {
    if (!billed) await refundUsage(db, userId, now()).catch(() => {});
    if (e instanceof AppError) throw e;
    console.error(`AI call failed (${feature})`, e);
    throw new AppError("AI_FAILED", FAILED_MESSAGE);
  }
}

/**
 * While exhausted, tries one tiny Haiku call on the API (never the CLI); success clears
 * the exhausted state. Does nothing when not exhausted.
 */
export async function recheckCredit(db: DB, api: AiClient | null): Promise<{ exhausted: boolean }> {
  if (!(await getExhausted(db))) return { exhausted: false };
  if (!api) return { exhausted: true };
  try {
    await logged(db, api, null, "api").generate({
      feature: "recheck",
      model: "claude-haiku-5-5",
      effort: "low",
      system: "Reply with JSON only.",
      prompt: "Set ok to true.",
      schema: z.object({ ok: z.boolean() }),
      maxTokens: 1000,
    });
  } catch (e) {
    if (!isCreditExhaustedError(e)) console.error("AI credit recheck failed", e);
    return { exhausted: true };
  }
  await setSetting(db, AI_KEYS.exhausted, null);
  return { exhausted: false };
}
