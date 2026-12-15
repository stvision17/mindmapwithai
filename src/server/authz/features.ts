import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { user } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { getSetting } from "@/server/services/settings";
import type { AiFeature } from "@/server/ai/client";
import type { BranchFeature } from "@/server/ai/branch";
import { FEATURE_OFF_MESSAGES, type FeatureBundle, type Features } from "@/lib/features";

/**
 * Paid feature bundles (spec 2026-12-03-paid-feature-permissions): `ai` = branch AI (expand, summarize, organize,
 * reduce, document), `search` = an expand that runs a web search, `meeting` = meeting STT and meeting AI.
 * The bundle names, the Features shape and the refusal messages are shared with the client (src/lib/features.ts).
 */
export { FEATURE_OFF_MESSAGES, type FeatureBundle, type Features };

/**
 * The master accounts' ids (JSON array). Seeded by drizzle/0015_feature_permissions.sql from usernames `hoons` and
 * `claude`; no API writes it. Masters have every bundle whatever their columns say.
 */
export const MASTER_USER_IDS_KEY = "auth.masterUserIds";

/** The masters' ids; an absent or malformed setting reads as none (tests, fresh installs). */
export async function getMasterUserIds(db: DB): Promise<string[]> {
  const v = await getSetting<unknown>(db, MASTER_USER_IDS_KEY, null);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
}

export async function isMaster(db: DB, userId: string): Promise<boolean> {
  return (await getMasterUserIds(db)).includes(userId);
}

/** The user's effective bundles (master → all on). An unknown user has none. */
export async function getFeatures(db: DB, userId: string): Promise<Features & { isMaster: boolean }> {
  if (await isMaster(db, userId)) return { ai: true, search: true, meeting: true, storage: true, isMaster: true };
  const [u] = await db
    .select({ ai: user.featAi, search: user.featSearch, meeting: user.featMeeting, storage: user.featStorage })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  return { ai: !!u?.ai, search: !!u?.search, meeting: !!u?.meeting, storage: !!u?.storage, isMaster: false };
}

export async function hasFeature(db: DB, userId: string, bundle: FeatureBundle): Promise<boolean> {
  return (await getFeatures(db, userId))[bundle];
}

/** Throws FEATURE_OFF (403) when the user lacks the bundle. */
export async function requireFeature(db: DB, userId: string, bundle: FeatureBundle): Promise<void> {
  if (!(await hasFeature(db, userId, bundle))) throw new AppError("FEATURE_OFF", FEATURE_OFF_MESSAGES[bundle]);
}

/** The bundle an AI call needs (exhaustive: a new feature must be placed here before it compiles). */
export function bundleFor(feature: AiFeature | BranchFeature): FeatureBundle {
  switch (feature) {
    case "expand":
    case "organize":
    case "reduce":
    case "summarize":
    case "document":
    case "recheck": // never billed to a user (recheckCredit does not go through runAiCall)
      return "ai";
    case "search":
      return "search";
    case "meeting_interim":
    case "meeting_final":
    case "meeting_terms":
    case "meeting_complete":
      return "meeting";
    default: {
      const never: never = feature;
      throw new Error(`unknown AI feature ${String(never)}`);
    }
  }
}
