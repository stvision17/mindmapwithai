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
};
