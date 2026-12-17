import { brand } from "@/brand";
/**
 * Pure mail builders: subject, plain text and simple HTML. Titles and links only — never note / memo text, node text,
 * report bodies or transcripts (contact addresses are unverified). No DB, no Yjs, no nodemailer.
 */

export const SUBJECT_PREFIX = brand.mailPrefix;
export const SUBJECT_MAX = 120;

export interface Mail {
  subject: string;
  text: string;
  html: string;
}

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

/** C0 controls (CR/LF/TAB…), DEL, C1 controls and the Unicode line/paragraph separators. */
const CONTROL_RE = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}${String.fromCharCode(0x2028, 0x2029)}]+`, "g");

/** One line of plain text: control characters become a space, runs of spaces collapse. */
export const oneLine = (s: string) => s.replace(CONTROL_RE, " ").replace(/ {2,}/g, " ").trim();

/** Prefix + single-line text, at most SUBJECT_MAX code points in total (cut with "…"). */
export function buildSubject(text: string): string {
  const full = [...(SUBJECT_PREFIX + oneLine(text))];
  if (full.length <= SUBJECT_MAX) return full.join("");
  return full.slice(0, SUBJECT_MAX - 1).join("").trimEnd() + "…";
}

/** `<APP_URL>/<path>`; each id segment is URL-encoded. */
export function appLink(base: string, ...segments: string[]): string {
  return `${base.replace(/\/+$/, "")}/${segments.map(encodeURIComponent).join("/")}`;
}

function wrap(lines: string[], link: { href: string; label: string }, settingsHref: string): { text: string; html: string } {
  const text = [...lines, "", `${link.label}: ${link.href}`, "", `알림 설정: ${settingsHref}`].join("\n");
  const html = [
    '<div style="font-family:sans-serif;font-size:14px;line-height:1.6;color:#222">',
    ...lines.map((l) => (l ? `<p style="margin:0 0 4px">${escapeHtml(l)}</p>` : "<br>")),
    `<p style="margin:16px 0"><a href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a></p>`,
    `<p style="margin:16px 0 0;font-size:12px;color:#777">알림 설정: <a href="${escapeHtml(settingsHref)}">${escapeHtml(settingsHref)}</a></p>`,
    "</div>",
  ].join("\n");
  return { text, html };
}

function mail(base: string, sentence: string, body: string[], linkPath: string[], linkLabel: string): Mail {
  const w = wrap([oneLine(sentence), ...body.map(oneLine)], { href: appLink(base, ...linkPath), label: linkLabel }, appLink(base, "settings"));
  return { ...w, subject: buildSubject(sentence) };
}

export function composeInvite(
  base: string,
  o: { inviter: string; targetKind: "project" | "map"; targetId: string; targetName: string },
): Mail {
  const sentence = `${oneLine(o.inviter)}님이 ${oneLine(o.targetName)}에 초대했어요`;
  const path = o.targetKind === "project" ? ["projects", o.targetId] : ["maps", o.targetId];
  return mail(base, sentence, [], path, o.targetKind === "project" ? "프로젝트 열기" : "맵 열기");
}

export interface DigestItem {
  projectName: string;
  title: string;
  startDate: string;
  endDate: string;
}

export function composeDigest(base: string, date: string, items: DigestItem[]): Mail {
  const sentence = `오늘(${date}) 시작하거나 끝나는 일정 ${items.length}건`;
  const lines = items.map((i) => `[${oneLine(i.projectName)}] ${oneLine(i.title)} (${i.startDate}–${i.endDate})`);
  return mail(base, sentence, ["", ...lines], ["schedule"], "일정 열기");
}

export function composeMeetingReport(base: string, o: { meetingId: string; title: string }): Mail {
  return mail(base, `회의 「${oneLine(o.title)}」 보고서가 완성됐어요`, [], ["meetings", o.meetingId], "회의 열기");
}

export function composeSignup(base: string, o: { nickname: string; username: string }): Mail {
  return mail(base, `새 가입 신청: ${oneLine(o.nickname)} (${oneLine(o.username)})`, [], ["admin"], "관리자 화면 열기");
}

export function composeTest(base: string): Mail {
  return mail(base, "시험 메일이에요", ["이 메일이 보이면 메일 알림을 받을 수 있어요."], [""], "마인드맵 열기");
}
