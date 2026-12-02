/**
 * R11 real-model check (spec §9): one synthetic meeting through the real model, before Task 7 is deployed.
 *
 *   npx tsx scripts/meeting-real-check.ts
 *
 * Reads ANTHROPIC_API_KEY from the process environment, after loading a dotenv file (ENV_FILE, default .env) into it as
 * server.ts does; the key is never printed. Uses only made-up data:
 * tests/fixtures/meeting-synthetic.txt (15 lines: a misheard term 대쉬보드 for the material's 대시보드, a relative date
 * 「다음 주 화요일」 and a todo due 12월 5일), a made-up material and a 12-node made-up meeting map. Never real meetings.
 *
 * Two calls, the same prompts, schemas and options the server sends (finalPartPrompt, completionPrompt):
 * 1. meeting_final (FinalSchema): then termItems and cleanScheduleCandidates as the server cleans them;
 * 2. meeting_complete (CompleteOpsSchema): then applyMapCompletion on a Y.Doc of the outline.
 * Prints the counts and the resolved schedule dates. Exit 0 = both calls parsed, ≥ 1 term, ≥ 1 schedule on the expected
 * date, ≥ 1 applied completion op, no exception; 1 = a check failed; 2 = no API key.
 */
import fs from "node:fs";
import path from "node:path";
import { config as loadEnv } from "dotenv";
import * as Y from "yjs";
import { addChild, initDoc } from "../src/lib/mindmap/doc";
import { createAnthropicAiClient, type AiUsage } from "../src/server/ai/client";
import { DEFAULT_MODELS, EFFORT, SYSTEM_PROMPTS } from "../src/server/ai/branch";
import {
  FINAL_MAX_RETRIES, FINAL_MAX_TOKENS, FINAL_TIMEOUT_MS, FinalSchema, finalPartPrompt, meetingOutline, termItems,
} from "../src/server/meetings/ai";
import { applyMapCompletion, COMPLETE_MAX_TOKENS, CompleteOpsSchema, completionPrompt } from "../src/server/meetings/map-complete";
import { materialForPrompt } from "../src/server/meetings/materials";
import { cleanScheduleCandidates } from "../src/server/meetings/schedule-review";
import { mmss, speakerLabel } from "../src/server/meetings/speakers";
import { MEETING_AI_USER_ID } from "../src/server/meetings/system-user";

loadEnv({ path: path.resolve(process.cwd(), process.env.ENV_FILE ?? ".env") });

/** A Tuesday: 「다음 주 화요일」 is then 2026-12-08, and 「12월 5일까지」 2026-12-05. */
const MEETING_DAY = "2026-12-01";
const NEXT_TUESDAY = "2026-12-08";
const DUE_DAY = "2026-12-05";
const NAMES = ["김하늘", "박지민", "이도윤"];
const MATERIAL = [
  "# 스마트 공장 대시보드 개편 기획",
  "",
  "- 대시보드 첫 화면: 설비 가동률, 불량률",
  "- 데이터 수집 주기: 현재 하루 1회",
  "- 접근 권한: 팀장 이상",
].join("\n");

/** The made-up meeting map: root + 11 branches, AI-owned (meeting-ai) and human ones mixed. */
function syntheticMap(): Y.Doc {
  const doc = new Y.Doc();
  const nodes = doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;
  const root = initDoc(doc, "회의: 대시보드 개편 회의");
  const add = (parent: string, text: string, by: "ai" | "human" = "ai") => {
    const id = addChild(doc, parent, text);
    const m = nodes.get(id)!;
    m.set("editedKind", by);
    m.set("editedBy", by === "ai" ? MEETING_AI_USER_ID : "person-1");
    m.set("editedAt", 1);
    return id;
  };
  const draft = add(root, "대시보드 시안");
  add(draft, "가동률 그래프 위치");
  add(draft, "불량률 그래프");
  const data = add(root, "데이터 수집");
  add(data, "수집 주기 한 시간 검토");
  add(root, "색상 규칙", "human");
  add(root, "다음 회의");
  add(root, "시안 최종본 마감");
  add(root, "모바일 화면");
  add(root, "접근 권한", "human");
  add(root, "서버 부하 확인");
  return doc;
}

async function main(): Promise<number> {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) {
    console.error("ANTHROPIC_API_KEY is not set: R11 not checked");
    return 2;
  }
  const ai = createAnthropicAiClient(key);
  const usage: AiUsage[] = [];

  const raw = fs
    .readFileSync(path.resolve(process.cwd(), "tests/fixtures/meeting-synthetic.txt"), "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim());
  const segs = raw.map((l, i) => {
    const m = /^화자(\d+):\s*(.*)$/.exec(l);
    if (!m) throw new Error(`fixture line ${i + 1} is not "화자n: text"`);
    return { id: `seg-${i}`, seq: i, startMs: i * 20_000, endMs: i * 20_000 + 18_000, text: m[2], speaker: Number(m[1]) - 1 };
  });
  const speakerMap = Object.fromEntries(NAMES.map((_, i) => [String(i), `att-${i}`]));
  const nameOf = new Map(NAMES.map((n, i) => [`att-${i}`, n]));
  const lines = segs.map((g, i) => {
    const who = speakerLabel(g.speaker, speakerMap, nameOf);
    return `${i + 1}. [${mmss(g.startMs)}${who ? ` ${who}` : ""}] ${g.text}`;
  });
  const materials = materialForPrompt(`### 개편 기획.md\n${MATERIAL}`);
  const doc = syntheticMap();
  const outline = meetingOutline(doc);
  console.log(`outline: ${outline.split("\n").length} nodes; transcript: ${lines.length} lines`);

  // 1. meeting_final
  const final = await ai.generate({
    feature: "meeting_final",
    model: DEFAULT_MODELS.meeting_final,
    effort: EFFORT.meeting_final,
    system: SYSTEM_PROMPTS.meeting_final,
    prompt: finalPartPrompt({ lines, report: null, outline, materials, meetingDay: MEETING_DAY }),
    schema: FinalSchema,
    maxTokens: FINAL_MAX_TOKENS,
    timeoutMs: FINAL_TIMEOUT_MS,
    maxRetries: FINAL_MAX_RETRIES,
    onUsage: (u) => usage.push(u),
  });
  const terms = termItems(final.terms ?? [], segs, new Set());
  const schedules = cleanScheduleCandidates(final.schedules ?? [], segs, { meetingDay: MEETING_DAY, attendees: NAMES });
  console.log("meeting_final parsed:", {
    summary: final.report.summary.length,
    decisions: final.report.decisions.length,
    todos: final.report.todos.length,
    review: final.review.length,
    delta: { add: final.delta.add.length, rewrite: final.delta.rewrite.length, remove: final.delta.remove.length, flags: final.delta.flags.length },
    termsRaw: (final.terms ?? []).length,
    schedulesRaw: (final.schedules ?? []).length,
  });
  for (const w of final.schedules ?? []) console.log("  raw schedule:", JSON.stringify(w));
  for (const t of terms) console.log(`  term: ${t.from} → ${t.to}`);
  for (const s of schedules) console.log(`  schedule: ${s.title} | ${s.startDate}${s.endDate !== s.startDate ? `..${s.endDate}` : ""}${s.assignee ? ` | ${s.assignee}` : ""}`);

  // 2. meeting_complete
  const ops = await ai.generate({
    feature: "meeting_complete",
    model: DEFAULT_MODELS.meeting_complete,
    effort: EFFORT.meeting_complete,
    system: SYSTEM_PROMPTS.meeting_complete,
    prompt: completionPrompt({ outline, report: final.report, lines, materials }),
    schema: CompleteOpsSchema,
    maxTokens: COMPLETE_MAX_TOKENS,
    timeoutMs: FINAL_TIMEOUT_MS,
    maxRetries: FINAL_MAX_RETRIES,
    onUsage: (u) => usage.push(u),
  });
  console.log("meeting_complete parsed:", {
    addCategory: ops.addCategory.length, move: ops.move.length, merge: ops.merge.length, rename: ops.rename.length, reorder: ops.reorder.length,
  });
  const result = applyMapCompletion(doc, ops, { commented: new Set() });
  const appliedOps = result.categories + result.moved + result.merged + result.renamed + result.reordered;
  console.log("completion applied:", { ...result, dropped: result.dropped.length });
  for (const d of result.dropped) console.log(`  dropped: ${d.op} ${d.id ?? ""} (${d.reason})`);
  console.log("map after completion:\n" + meetingOutline(doc));
  console.log("usage:", usage.map((u) => `${u.model} in ${u.inputTokens} out ${u.outputTokens}`).join("; "));

  const checks: [string, boolean][] = [
    ["≥ 1 term", terms.length >= 1],
    [`≥ 1 schedule on ${NEXT_TUESDAY} (다음 주 화요일)`, schedules.some((s) => s.startDate === NEXT_TUESDAY)],
    [`(info) a schedule on ${DUE_DAY} (12월 5일까지)`, true],
    ["≥ 1 applied completion op", appliedOps >= 1],
  ];
  if (!schedules.some((s) => s.startDate === DUE_DAY)) console.log(`note: no schedule on ${DUE_DAY} (not required)`);
  for (const [name, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  return checks.every(([, ok]) => ok) ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error("R11 check failed with an exception:", e instanceof Error ? e.message : e);
    process.exit(1);
  });
