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
  original: string;
  suggestion?: string;
  reason: string;
  state: "open" | "accepted" | "reverted";
};

export type DeltaDropReason =
  | "unknown-id"
  | "protected"
  | "protected-descendant"
  | "root"
  | "too-large"
  | "stale"
  | "cap"
  | "invalid"
  | "map-full";

export type DeltaResult = {
  added: number;
  rewritten: number;
  removed: number;
  flagged: number;
  dropped: { op: string; id?: string; reason: DeltaDropReason }[];
};

export type { MapDelta } from "./map-delta";
