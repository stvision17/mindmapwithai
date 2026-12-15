/**
 * Meeting types shared by the AI, review, events and export modules. Import them from here,
 * never from ai.ts (which pulls in the AI client).
 */

export type MeetingReport = {
  summary: string[];
  decisions: string[];
  todos: { task: string; owner?: string; due?: string }[];
};

/** flag = 🔴 (이상한 점: 잘못 들은 듯한 단어, 앞뒤 모순, 숫자 확인), fix = 🔵 (수정한 문장) */
export type ReviewItem = {
  id: string;
  kind: "flag" | "fix";
  segmentId: string;
  /** The segment's seq: a re-run replaces the final segments (new ids), and the item follows its seq. */
  seq: number;
  original: string;
  suggestion?: string;
  reason: string;
  state: "open" | "accepted" | "reverted";
  /** The user typed `suggestion` themselves (직접 수정); the carry and revert treat it like a fix. */
  edited?: boolean;
};

export type ReviewAction = "accept" | "revert" | "edit";

export type DeltaDropReason =
  | "unknown-id"
  | "protected"
  | "protected-descendant"
  | "root"
  | "too-large"
  | "stale"
  | "cap"
  | "invalid"
  /** An add whose text repeats a sibling's under the same parent. */
  | "duplicate"
  | "map-full";

export type DeltaResult = {
  added: number;
  rewritten: number;
  removed: number;
  flagged: number;
  dropped: { op: string; id?: string; reason: DeltaDropReason }[];
};

export type { MapDelta } from "./map-delta";

/** A schedule the final pass found in the meeting (일정 검토). Approving it creates a `schedule_item`. */
export type ScheduleCandidate = {
  id: string;
  title: string;
  startDate: string;
  endDate: string;
  timeText?: string;
  assignee?: string;
  /** The transcript line (segment text) the schedule comes from, and its start time. */
  quote: string;
  atMs: number;
  state: "open" | "approved" | "skipped";
  scheduleItemId?: string;
  /** What was saved on approval (the person may have changed the AI's title and dates); shown on an approved row. */
  approved?: { title: string; startDate: string; endDate: string };
  /** The schedule_item of a cancelled approval (it stays); a new approval reuses it while it still exists. */
  previousItemId?: string;
};

/** One meeting material (자료) as listed on the meeting page: never the markdown itself. `chars` = its length. */
export type MaterialDto = {
  id: string;
  name: string;
  format: "md" | "txt" | "docx" | "pptx";
  chars: number;
  terms: string[];
  createdAt: string;
  /** The kept original (stored_file); null for materials uploaded before originals were kept. */
  fileId: string | null;
};

/** One exact text change, recorded so 되돌리기 restores only what is still as written. key: segment seq | report path ("summary.0", "todos.2.task") | `${nodeId}:text|note`. */
export type TermChange = { key: string; before: string; after: string };

/** 🟣 용어 검토: a term the final pass found misheard or miswritten across the whole transcript. */
export type TermReviewItem = {
  id: string;
  from: string;
  to: string;
  reason: string;
  state: "open" | "accepted" | "skipped" | "reverted";
  /** `to` was typed by the person (직접 수정). */
  edited?: boolean;
  applied?: { segments: TermChange[]; report: TermChange[]; nodes: TermChange[] };
};

export type TermAction = "accept" | "edit" | "skip" | "revert";

/** A term item on the meeting page: without the recorded changes, with how often `from` is in the final transcript now. */
export type TermReviewDto = Omit<TermReviewItem, "applied"> & { occurrences: number };

/** Why one map completion op was not applied (dropped individually; the others still apply). */
export type CompletionDropReason = "unknown-id" | "root" | "cycle" | "stale" | "invalid" | "has-comments" | "has-content" | "cap" | "map-full";

/** What one map completion (맵 완성, 2단계) changed. */
export type CompletionResult = {
  categories: number;
  moved: number;
  merged: number;
  renamed: number;
  reordered: number;
  dropped: { op: string; id?: string; reason: CompletionDropReason }[];
};

/**
 * The last map completion of a meeting (`meeting_report.completion`), shown as the banner: `done` with the counts and
 * the 「맵 완성 전 (자동 저장)」 version to undo to (null when nothing changed; `undone` once 되돌리기 restored it), or
 * `failed` (「맵 정리 실패 · 다시 시도」). `skipped`: it ran with nothing to tidy (no banner). `running`: stored only on
 * the server while 「자료로 다시 정리」 / 다시 시도 runs, with the state before it (`prev`) and the new outcome once
 * saved (`result`); the run's end stores `result ?? prev`, a restart meanwhile `result ?? failed` (queue resetStuck).
 * The page never sees it (getMeetingDetail shows `result ?? prev`).
 */
export type CompletionState =
  | {
      state: "done";
      versionId: string | null;
      categories: number;
      moved: number;
      merged: number;
      renamed: number;
      reordered?: number;
      undone?: boolean;
      at: string;
    }
  | { state: "failed"; at: string }
  | { state: "skipped"; at: string }
  | { state: "running"; prev: CompletionState | null; result?: CompletionState; at: string };
