import * as Y from "yjs";
import { z } from "zod";
import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { map } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { can, getMapAccess } from "@/server/authz/permissions";
import { getRuntime, type CollabHandle } from "@/server/runtime";
import { getSetting, setSetting } from "@/server/services/settings";
import { currentState } from "@/server/services/versions";
import { getTree } from "@/lib/mindmap/doc";
import { findInTree, treeToOutline } from "@/lib/mindmap/outline";
import { isCreditExhaustedError, type AiClient, type AiRequest, type AiUsage } from "./client";
import { DEFAULT_MODELS, expandBranch, mapToDocument, organizeBranch, reduceBranch, summarizeMap, type BranchFeature } from "./branch";
import { branchRefs } from "./refs";
import type { OrganizeItem, ReduceItem } from "@/lib/mindmap/aiApply";
import { checkAndRecordUsage, isSelectableModel, logAiCall, refundUsage } from "./usage";

export const AI_KEYS = {
  /** `{ since: ISO string }` while the API account is out of credit; absent otherwise. */
  exhausted: "ai.creditExhausted",
  /** The one user (the master) whose requests may run on this PC's `claude` CLI while exhausted. */
  cliUser: "ai.cliFallbackUserId",
  budget: "ai.creditBudgetUsd",
  model: (f: BranchFeature) => `ai.model.${f}`,
} as const;
export const AI_BUDGET_DEFAULT = 100;
export const EXHAUSTED_MESSAGE = "AI 사용량이 모두 소진되었습니다. 관리자에게 문의해 주세요";
const FAILED_MESSAGE = "AI 요청을 처리하지 못했어요. 잠시 후 다시 시도해 주세요";
/** Keeps prompts far below Haiku's 100K-token price step (rejected, never truncated). */
export const MAX_OUTLINE_CHARS = 40_000;

export type AiInput =
  | { feature: "expand"; mapId: string; nodeId: string; count?: number }
  | { feature: "organize"; mapId: string; nodeId: string }
  | { feature: "reduce"; mapId: string; nodeId: string }
  | { feature: "summarize"; mapId: string }
  | { feature: "document"; mapId: string };

export type AiOutput =
  | { feature: "expand"; ideas: string[] }
  /** The branch's new children with real node ids (see `OrganizeItem`). */
  | { feature: "organize"; items: OrganizeItem[] }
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
  return isSelectableModel(m) ? m : DEFAULT_MODELS[f];
}

/** Wraps a client so every call it makes is written to `ai_call_log`. */
function logged(db: DB, client: AiClient, userId: string | null, via: "api" | "cli", onBilled?: () => void): AiClient {
  return {
    async generate<T>(req: AiRequest<T>): Promise<T> {
      const pending: Promise<void>[] = [];
      const onUsage = (u: AiUsage) => {
        onBilled?.();
        pending.push(logAiCall(db, { userId, feature: req.feature, via, requestedModel: req.model, usage: u }).catch((e) => console.error("ai log", e)));
        req.onUsage?.(u);
      };
      try {
        return await client.generate({ ...req, onUsage });
      } finally {
        await Promise.all(pending);
      }
    },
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

async function execute(ai: AiClient, deps: AiDeps, input: AiInput): Promise<AiOutput> {
  const { tree, title } = await loadTree(deps, input.mapId);
  const model = await modelFor(deps.db, input.feature);
  if (input.feature === "expand" || input.feature === "organize" || input.feature === "reduce") {
    const found = findInTree(tree, input.nodeId);
    if (!found) throw new AppError("NOT_FOUND", "노드를 찾을 수 없습니다");
    if (input.feature === "expand") {
      const ideas = await expandBranch(ai, {
        mapOutline: capped(treeToOutline(tree)),
        nodePath: found.path,
        count: input.count,
        existingChildren: found.node.children.map((c) => c.text),
        model,
      });
      return { feature: "expand", ideas };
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
 * Runs one AI feature for `userId` (always the session user). Order: permission, credit
 * state, monthly quota, call, log. The CLI is used only for the configured master while
 * the API is out of credit; nobody else's request ever reaches it.
 */
export async function runAi(deps: AiDeps, userId: string, input: AiInput): Promise<AiOutput> {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  const access = await getMapAccess(db, userId, input.mapId);
  if (!access) throw new AppError("NOT_FOUND", "맵을 찾을 수 없습니다");
  if (!can(access, "edit")) throw new AppError("FORBIDDEN", "편집 권한이 있어야 AI를 쓸 수 있어요");

  const cliUser = await getSetting<string | null>(db, AI_KEYS.cliUser, null);
  // The master must still be an administrator (checked again on every request).
  const isMaster = !!cliUser && cliUser === userId && access.isAdmin && !!deps.cli;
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
    if (exhausted) return await execute(logged(db, deps.cli!, userId, "cli", markBilled), deps, input);
    try {
      return await execute(logged(db, deps.api!, userId, "api", markBilled), deps, input);
    } catch (e) {
      if (!isCreditExhaustedError(e)) throw e;
      await setSetting(db, AI_KEYS.exhausted, { since: now().toISOString() });
      if (!isMaster) throw new AppError("AI_EXHAUSTED", EXHAUSTED_MESSAGE);
      return await execute(logged(db, deps.cli!, userId, "cli", markBilled), deps, input);
    }
  } catch (e) {
    if (!billed) await refundUsage(db, userId, now()).catch(() => {});
    if (e instanceof AppError) throw e;
    console.error("AI call failed", e);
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
