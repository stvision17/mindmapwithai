import { describe, expect, it } from "vitest";
import { adminRowControls, branchAiOffMessage, bundleForBranchAi, featureOffMessage, FEATURE_OFF_MESSAGES } from "@/lib/features";
import { FEATURE_OFF_MESSAGES as SERVER_MESSAGES } from "@/server/authz/features";

const none = { ai: false, search: false, meeting: false, storage: false };
const all = { ai: true, search: true, meeting: true, storage: true };

describe("client paid-bundle helpers", () => {
  it("uses the exact refusal messages, shared with the server", () => {
    expect(FEATURE_OFF_MESSAGES).toEqual({
      ai: "AI 기능 권한이 없어요. 관리자에게 요청하세요",
      search: "웹 검색 권한이 없어요. 관리자에게 요청하세요",
      meeting: "회의 기능 권한이 없어요. 관리자에게 요청하세요",
      storage: "저장소 연결 권한이 없어요. 관리자에게 요청하세요",
    });
    expect(SERVER_MESSAGES).toBe(FEATURE_OFF_MESSAGES);
  });

  it("maps branch AI to its bundle like the server: a 검색 expand needs search, the rest ai", () => {
    expect(bundleForBranchAi("expand", "카페 창업")).toBe("ai");
    expect(bundleForBranchAi("expand", "카페 창업 검색")).toBe("search");
    expect(bundleForBranchAi("expand")).toBe("ai");
    for (const k of ["organize", "reduce", "summarize", "document"] as const) expect(bundleForBranchAi(k, "검색")).toBe("ai");
  });

  it("blocks only a bundle that is known to be off", () => {
    expect(featureOffMessage(null, "ai")).toBeNull();
    expect(featureOffMessage(undefined, "meeting")).toBeNull();
    expect(featureOffMessage(all, "meeting")).toBeNull();
    expect(featureOffMessage(none, "meeting")).toBe(FEATURE_OFF_MESSAGES.meeting);
  });

  it("ai on, search off: a plain expand runs, a search expand is refused with the search message", () => {
    const f = { ai: true, search: false, meeting: false, storage: false };
    expect(branchAiOffMessage(f, "expand", "아이디어")).toBeNull();
    expect(branchAiOffMessage(f, "expand", "자료 검색")).toBe(FEATURE_OFF_MESSAGES.search);
    expect(branchAiOffMessage(f, "summarize")).toBeNull();
  });

  it("search only: a search expand runs, everything else is refused with the ai message", () => {
    const f = { ai: false, search: true, meeting: false, storage: false };
    expect(branchAiOffMessage(f, "expand", "자료 검색")).toBeNull();
    for (const k of ["organize", "reduce", "summarize", "document"] as const) expect(branchAiOffMessage(f, k)).toBe(FEATURE_OFF_MESSAGES.ai);
    expect(branchAiOffMessage(f, "expand", "아이디어")).toBe(FEATURE_OFF_MESSAGES.ai);
  });
});

describe("admin users row controls", () => {
  const member = { status: "active", role: "user", isMaster: false };
  const admin = { status: "active", role: "admin", isMaster: false };
  const master = { status: "active", role: "admin", isMaster: true };

  it("active rows get unlocked switches, reset and ban (ban not on admins)", () => {
    expect(adminRowControls(member, false)).toEqual({ switches: true, switchesLocked: false, resetPassword: true, ban: true });
    expect(adminRowControls(admin, false)).toEqual({ switches: true, switchesLocked: false, resetPassword: true, ban: false });
  });

  it("pending rows get no switches, reset or ban", () => {
    expect(adminRowControls({ status: "pending", role: "user" }, true)).toEqual({ switches: false, switchesLocked: false, resetPassword: false, ban: false });
  });

  it("a master row: switches locked on; reset only for a master viewer; never ban", () => {
    expect(adminRowControls(master, false)).toEqual({ switches: true, switchesLocked: true, resetPassword: false, ban: false });
    expect(adminRowControls(master, true)).toEqual({ switches: true, switchesLocked: true, resetPassword: true, ban: false });
  });
});
