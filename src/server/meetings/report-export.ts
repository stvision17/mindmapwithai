import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { AppError } from "@/server/errors";
import type { TreeNode } from "@/lib/mindmap/doc";
import { MAX_EXPORT_NODES, countNodes } from "@/server/export/common";
import { mapToMarkdown } from "@/server/export/markdown";
import { mapToDocx } from "@/server/export/docx";
import { mapToPptx } from "@/server/export/pptx";
import { mapToHwpx } from "@/server/export/hwpx";
import type { ExportFormat, ExportResult } from "@/server/export";
import { getMeetingAccess, getMeetingDetail, type Meeting, type MeetingAttendee } from "./service";
import { saveFile, type StoredFileDto } from "@/server/storage/files";
import type { SegmentDto } from "./events";
import { mmss, speakerLabel } from "./speakers";
import type { MeetingReport } from "./types";

/**
 * Meeting report → the exporters' TreeNode (title, 회의 정보, 요약, 결정 사항, 할 일, 회의록) and the download.
 * Types come from ./types, never from ai.ts (the meeting AI stays out of the Next-bundled graph).
 * The exporters escape every string themselves (XML escaping, control characters); texts are passed as plain text.
 */

/** The report's formats: the map exports' document formats (the map PDF draws a map, not a report). */
export type ReportFormat = Exclude<ExportFormat, "pdf">;

const CONTENT_TYPES: Record<ReportFormat, string> = {
  md: "text/markdown; charset=utf-8",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  hwpx: "application/hwp+zip",
};

export const isReportFormat = (f: unknown): f is ReportFormat => typeof f === "string" && Object.hasOwn(CONTENT_TYPES, f);

/** Sections leave room for the title, the headings and the 회의 정보 rows. */
const RESERVED_NODES = 40;

let seq = 0;
function node(text: string, children: TreeNode[] = []): TreeNode {
  return {
    id: `x${seq++}`, parentId: null, text, order: 0, collapsed: false, color: null, emoji: null, icon: null, note: "", link: null, path: null, file: null,
    imageUrl: null, checked: null, editedBy: null, editedKind: null, editedAt: null, layout: null, flag: null, meetingSpan: null, children,
  };
}

const list = (items: string[]) => (items.length ? items.map((t) => node(t)) : [node("없음")]);

function durationText(ms: number): string {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h) return `${h}시간 ${m}분`;
  return m ? `${m}분 ${s % 60}초` : `${s}초`;
}

function dateText(d: Date): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(d).map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

type Turn = { startMs: number; who: string | null; text: string; mixed?: boolean };

/** Consecutive segments of one speaker form a turn; the speaker is the mapped attendee name (else 화자n). */
function turnsOf(m: Meeting, attendees: MeetingAttendee[], segments: SegmentDto[]): Turn[] {
  const nameOf = new Map(attendees.map((a) => [a.id, a.name]));
  const turns: Turn[] = [];
  for (const s of [...segments].sort((a, b) => a.seq - b.seq)) {
    const text = s.text.trim();
    if (!text) continue;
    const who = speakerLabel(s.speaker, m.speakerMap, nameOf);
    const last = turns[turns.length - 1];
    if (last && last.who === who) last.text += ` ${text}`;
    else turns.push({ startMs: s.startMs, who, text });
  }
  return turns;
}

const turnLine = (t: Turn) => `[${mmss(t.startMs)}] ${t.who ? `${t.who}: ` : ""}${t.text}`;

export function reportToTree(m: Meeting, attendees: MeetingAttendee[], report: MeetingReport, segments: SegmentDto[]): TreeNode {
  let turns = turnsOf(m, attendees, segments);
  // the exporters refuse more than MAX_EXPORT_NODES nodes: join neighbouring turns until the minutes fit (nothing is dropped)
  const budget = MAX_EXPORT_NODES - RESERVED_NODES - report.summary.length - report.decisions.length - report.todos.length;
  while (turns.length > Math.max(1, budget)) {
    const merged: Turn[] = [];
    for (let i = 0; i < turns.length; i += 2) {
      const a = turns[i];
      const b = turns[i + 1];
      // differing speakers: the joined turn has no speaker of its own and every part keeps its own label
      const part = (t: Turn) => `${t.who ?? "화자 미상"}: ${t.text}`;
      merged.push(b ? (a.who === b.who && !a.mixed && !b.mixed ? { startMs: a.startMs, who: a.who, text: `${a.text} ${b.text}` } : { startMs: a.startMs, who: null, mixed: true, text: `${a.mixed ? a.text : part(a)} ${b.mixed ? b.text : part(b)}` }) : a);
    }
    turns = merged;
  }
  const names = attendees.map((a) => a.name);
  const when = m.startedAt ?? m.createdAt;
  return node(m.title, [
    node("회의 정보", [
      node(`날짜: ${dateText(when)}`),
      node(`길이: ${durationText(m.durationMs)}`),
      node(`참석자: ${names.length ? names.join(", ") : "없음"}`),
    ]),
    node("요약", list(report.summary)),
    node("결정 사항", list(report.decisions)),
    node("할 일", list(report.todos.map((t) => { const who = [t.owner, t.due].filter(Boolean).join(", "); return who ? `${t.task} — ${who}` : t.task; }))),
    node("회의록", turns.length ? turns.map((t) => node(turnLine(t))) : [node("없음")]),
  ]);
}

/** Builds the download of a meeting's final report and transcript. View access is enough. */
export async function exportMeeting(db: DB, user: SessionUser, meetingId: string, format: ReportFormat): Promise<ExportResult> {
  if (!isReportFormat(format)) throw new AppError("VALIDATION", "지원하지 않는 형식입니다");
  const d = await getMeetingDetail(db, user, meetingId);
  const final = d.report?.final;
  if (!final) throw new AppError("CONFLICT", "아직 보고서가 없어요");
  const tree = reportToTree(d.meeting, d.attendees, final, d.segments);
  if (countNodes(tree) > MAX_EXPORT_NODES) throw new AppError("VALIDATION", `내용이 너무 길어 내보낼 수 없습니다`);
  const title = d.meeting.title;
  const body =
    format === "md" ? Buffer.from(mapToMarkdown(title, tree), "utf8")
    : format === "docx" ? await mapToDocx(title, tree)
    : format === "pptx" ? await mapToPptx(title, tree)
    : await mapToHwpx(title, tree);
  const name = [...title].slice(0, 100).join("");
  return { filename: `${name} 회의록.${format}`, contentType: CONTENT_TYPES[format], body };
}

/** 「프로젝트에 저장」: the same file as the download, kept in the project storage (manage access). */
export async function saveMinutes(db: DB, user: SessionUser, meetingId: string, format: ReportFormat): Promise<StoredFileDto> {
  const { meeting: m, access } = await getMeetingAccess(db, user, meetingId);
  if (access !== "manage") throw new AppError("FORBIDDEN", "회의록을 저장할 권한이 없어요");
  const r = await exportMeeting(db, user, meetingId, format);
  return saveFile(db, { projectId: m.projectId, kind: "minutes", meetingId, name: r.filename, bytes: new Uint8Array(r.body), uploadedBy: user.id });
}
