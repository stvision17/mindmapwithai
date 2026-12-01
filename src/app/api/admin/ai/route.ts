import { eq } from "drizzle-orm";
import { requireAdmin } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { user } from "@/server/db/schema";
import { AI_KRW_PER_USD_KEY, getAiKrwPerUsd, getSetting, isKrwPerUsd, setSetting } from "@/server/services/settings";
import { AI_BUDGET_DEFAULT, AI_KEYS, getExhausted, modelFor } from "@/server/ai/service";
import { DEFAULT_MODELS, SEARCH_MODELS, type BranchFeature } from "@/server/ai/branch";
import { isSelectableModel, monthlyAiReport, SELECTABLE_MODELS } from "@/server/ai/usage";
import { getAi } from "@/server/ai/runtime";
import { MEETING_AI_USER_ID } from "@/server/meetings/system-user";
import { meetingsEnabled } from "@/server/meetings/flag";

export const dynamic = "force-dynamic";

const FEATURES = Object.keys(DEFAULT_MODELS) as BranchFeature[];

async function snapshot() {
  const db = getRuntime().db;
  const ai = getAi();
  const models = Object.fromEntries(await Promise.all(FEATURES.map(async (f) => [f, await modelFor(db, f)])));
  return {
    report: await monthlyAiReport(db),
    budgetUsd: await getSetting<number>(db, AI_KEYS.budget, AI_BUDGET_DEFAULT),
    krwPerUsd: await getAiKrwPerUsd(db),
    exhausted: await getExhausted(db),
    cliFallbackUserId: await getSetting<string | null>(db, AI_KEYS.cliUser, null),
    models,
    defaultModels: DEFAULT_MODELS,
    selectableModels: SELECTABLE_MODELS,
    /** Models allowed for the web search feature (a subset of selectableModels). */
    searchModels: SEARCH_MODELS,
    apiConfigured: !!ai.api,
    fake: ai.fake,
    /** The page hides the meeting model rows while meetings are off (M-2). */
    meetingsEnabled: meetingsEnabled(),
  };
}

export async function GET(req: Request) {
  try {
    await requireAdmin(req.headers);
    return Response.json(await snapshot());
  } catch (e) {
    return errorResponse(e);
  }
}

/** Body: any of { budgetUsd, krwPerUsd, cliFallbackUserId (id | null), models: { feature: model } }. */
export async function PUT(req: Request) {
  try {
    await requireAdmin(req.headers);
    const db = getRuntime().db;
    const b = await readJson(req);
    // Budget and rate come from one form: check both before saving either.
    if (b.budgetUsd !== undefined) {
      const n = b.budgetUsd;
      if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 1_000_000) {
        throw new AppError("VALIDATION", "예산은 0 이상의 숫자여야 합니다");
      }
    }
    if (b.krwPerUsd !== undefined && !isKrwPerUsd(b.krwPerUsd)) {
      throw new AppError("VALIDATION", "환율은 500~5,000 사이의 정수(원)여야 합니다");
    }
    if (b.budgetUsd !== undefined) await setSetting(db, AI_KEYS.budget, b.budgetUsd);
    if (b.krwPerUsd !== undefined) await setSetting(db, AI_KRW_PER_USD_KEY, b.krwPerUsd);
    if (b.cliFallbackUserId !== undefined) {
      const id = b.cliFallbackUserId;
      if (id === null || id === "") {
        await setSetting(db, AI_KEYS.cliUser, null);
      } else {
        if (typeof id !== "string") throw new AppError("VALIDATION", "잘못된 사용자입니다");
        // the meeting AI system user is never a person's CLI login, whatever its row says
        if (id === MEETING_AI_USER_ID) throw new AppError("VALIDATION", "관리자 계정만 지정할 수 있어요");
        const [u] = await db.select({ id: user.id, role: user.role }).from(user).where(eq(user.id, id)).limit(1);
        // Only an administrator account can be the CLI master (it runs on this PC's own login).
        if (!u || u.role !== "admin") throw new AppError("VALIDATION", "관리자 계정만 지정할 수 있어요");
        await setSetting(db, AI_KEYS.cliUser, id);
      }
    }
    if (b.models !== undefined) {
      if (!b.models || typeof b.models !== "object") throw new AppError("VALIDATION", "잘못된 모델 설정입니다");
      for (const [f, m] of Object.entries(b.models as Record<string, unknown>)) {
        if (!FEATURES.includes(f as BranchFeature)) throw new AppError("VALIDATION", `알 수 없는 기능: ${f}`);
        if (!isSelectableModel(m)) throw new AppError("VALIDATION", `쓸 수 없는 모델: ${String(m)}`);
        if (f === "search" && !SEARCH_MODELS.includes(m)) throw new AppError("VALIDATION", `웹 검색에 쓸 수 없는 모델: ${m}`);
        await setSetting(db, AI_KEYS.model(f as BranchFeature), m === DEFAULT_MODELS[f as BranchFeature] ? null : m);
      }
    }
    return Response.json(await snapshot());
  } catch (e) {
    return errorResponse(e);
  }
}
