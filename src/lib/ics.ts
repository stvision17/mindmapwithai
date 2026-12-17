import { brand } from "@/brand";
/** Minimal RFC 5545 writer for all-day events (pure, no I/O). */

export interface IcsEvent {
  uid: string;
  dtstamp: Date;
  /** YYYY-MM-DD, inclusive. */
  start: string;
  /** YYYY-MM-DD, exclusive (the day after the last day). */
  endExclusive: string;
  summary: string;
  description: string;
}

const MAX_OCTETS = 75;
const utf8 = new TextEncoder();

/**
 * RFC 5545 TEXT escaping: control characters (C0 except TAB/LF/CR, and DEL) are dropped, then
 * backslash first, then `;` `,` and every newline form.
 */
export function escapeText(s: string): string {
  return s
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|\r|\n/g, "\\n");
}

/**
 * Folds a content line so each physical line is at most 75 octets (CRLF excluded); continuation
 * lines start with one space, which counts toward the 75. Splits only between code points, so a
 * multi-byte UTF-8 character is never cut.
 */
export function foldLine(line: string): string {
  const out: string[] = [];
  let cur = "";
  let curOctets = 0;
  for (const ch of line) {
    const n = utf8.encode(ch).length;
    if (curOctets + n > MAX_OCTETS) {
      out.push(cur);
      cur = " ";
      curOctets = 1;
    }
    cur += ch;
    curOctets += n;
  }
  out.push(cur);
  return out.join("\r\n");
}

/** YYYY-MM-DD plus `n` days, computed in UTC so the host time zone never shifts the day. */
export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

const icsDate = (day: string) => day.replace(/-/g, "");
const icsStamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

export function buildCalendar(events: IcsEvent[]): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//STVISION//Mindmap//KO",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${brand.calendarName}`,
    "X-WR-TIMEZONE:Asia/Seoul",
  ];
  for (const e of events) {
    lines.push(
      "BEGIN:VEVENT",
      `UID:${escapeText(e.uid)}`,
      `DTSTAMP:${icsStamp(e.dtstamp)}`,
      `DTSTART;VALUE=DATE:${icsDate(e.start)}`,
      `DTEND;VALUE=DATE:${icsDate(e.endExclusive)}`,
      `SUMMARY:${escapeText(e.summary)}`,
      `DESCRIPTION:${escapeText(e.description)}`,
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return lines.map(foldLine).join("\r\n") + "\r\n";
}
