/**
 * Paid feature bundles, client-safe part (spec 2026-12-03-paid-feature-permissions). The server gate lives in
 * src/server/authz/features.ts and re-exports these; the client only uses them to disable buttons and explain why.
 */
export type FeatureBundle = "ai" | "search" | "meeting" | "storage";
export interface Features {
  ai: boolean;
  search: boolean;
  meeting: boolean;
  storage: boolean;
}

export const FEATURE_OFF_MESSAGES: Record<FeatureBundle, string> = {
  ai: "AI 기능 권한이 없어요. 관리자에게 요청하세요",
  search: "웹 검색 권한이 없어요. 관리자에게 요청하세요",
  meeting: "회의 기능 권한이 없어요. 관리자에게 요청하세요",
  storage: "저장소 연결 권한이 없어요. 관리자에게 요청하세요",
};

/** Branch AI kinds the map editor can start. */
export type BranchAiKind = "expand" | "organize" | "reduce" | "summarize" | "document";

/**
 * The bundle a branch AI call needs, as the server decides it: an expand on a node whose text asks for a web
 * search (`wantsSearch`: the text has 검색) needs `search` alone; every other kind (and a plain expand) needs `ai`.
 */
export function bundleForBranchAi(kind: BranchAiKind, nodeText?: string | null): FeatureBundle {
  return kind === "expand" && !!nodeText?.includes("검색") ? "search" : "ai";
}

/**
 * The refusal message when `features` lacks `bundle`, else null. Unknown features (still loading, or the
 * request failed) block nothing: the server refuses anyway and its message is shown.
 */
export function featureOffMessage(features: Features | null | undefined, bundle: FeatureBundle): string | null {
  if (!features || features[bundle]) return null;
  return FEATURE_OFF_MESSAGES[bundle];
}

/** Shorthand: the refusal message for one branch AI action on a node (null = allowed). */
export function branchAiOffMessage(features: Features | null | undefined, kind: BranchAiKind, nodeText?: string | null): string | null {
  return featureOffMessage(features, bundleForBranchAi(kind, nodeText));
}

/** Admin users page: which controls an admin sees on one row. */
export function adminRowControls(row: { status: string; role: string | null; isMaster?: boolean }, viewerIsMaster: boolean) {
  const active = row.status === "active";
  const master = !!row.isMaster;
  return {
    /** The three switches: on active rows; a master's are shown on and locked. */
    switches: active,
    switchesLocked: master,
    /** Another admin cannot reset a master's password (the server refuses it too). */
    resetPassword: active && (!master || viewerIsMaster),
    /** Ban stays hidden for every admin row (masters are admins). */
    ban: active && row.role !== "admin" && !master,
  };
}
