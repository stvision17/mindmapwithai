import { describe, expect, it } from "vitest";
import { addDays, buildCalendar, escapeText, foldLine, type IcsEvent } from "@/lib/ics";
import { brand } from "@/brand";

const unfold = (s: string) => s.replace(/\r\n /g, "");
const octets = (s: string) => Buffer.byteLength(s, "utf8");

const ev = (o: Partial<IcsEvent> = {}): IcsEvent => ({
  uid: "abc@stvision-mindmap",
  dtstamp: new Date(Date.UTC(2026, 10, 29, 3, 4, 5)),
  start: "2026-11-29",
  endExclusive: "2026-12-01",
  summary: "[팀] 기획안",
  description: "상태: 예정",
  ...o,
});

describe("escapeText", () => {
  it("escapes backslash, semicolon, comma and newlines", () => {
    expect(escapeText("a\\b;c,d\ne")).toBe("a\\\\b\\;c\\,d\\ne");
    expect(escapeText("x\r\ny\rz")).toBe("x\\ny\\nz");
  });
  it("drops C0 control characters and DEL but keeps tab and newlines", () => {
    expect(escapeText("a\x00b\x07c\x0Bd\x0Ce\x1Bf\x7Fg\th\ni")).toBe("abcdefg\th\\ni");
  });
  it("escapes the backslash first (no double escaping)", () => {
    expect(escapeText("\\,")).toBe("\\\\\\,");
  });
});

describe("foldLine", () => {
  it("keeps short lines as is", () => {
    expect(foldLine("SUMMARY:hi")).toBe("SUMMARY:hi");
  });
  it("folds a 60-char Korean summary into lines of at most 75 octets without splitting characters", () => {
    const title = "가나다라마바사아자차카타파하".repeat(5).slice(0, 60);
    expect([...title]).toHaveLength(60);
    const line = `SUMMARY:${escapeText(`[프로젝트] ${title}`)}`;
    const folded = foldLine(line);
    const parts = folded.split("\r\n");
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(octets(p)).toBeLessThanOrEqual(75);
      expect(p).not.toContain("�");
    }
    for (const p of parts.slice(1)) expect(p.startsWith(" ")).toBe(true);
    expect(unfold(folded)).toBe(line);
    // every chunk is valid UTF-8 on its own: re-decoding the bytes gives the same text
    for (const p of parts) expect(Buffer.from(p, "utf8").toString("utf8")).toBe(p);
  });
  it("does not split astral characters (surrogate pairs)", () => {
    const line = `SUMMARY:${"😀".repeat(40)}`;
    const parts = foldLine(line).split("\r\n");
    for (const p of parts) {
      expect(octets(p)).toBeLessThanOrEqual(75);
      expect(p).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
    expect(unfold(foldLine(line))).toBe(line);
  });
});

describe("addDays", () => {
  it("adds days across month and year ends, independent of local time zone", () => {
    expect(addDays("2026-11-30", 1)).toBe("2026-12-01");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2026-11-29", -183)).toBe("2026-05-30");
  });
});

describe("buildCalendar", () => {
  it("writes the calendar header and CRLF line endings only", () => {
    const out = buildCalendar([ev()]);
    expect(out.startsWith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//STVISION//Mindmap//KO\r\n")).toBe(true);
    expect(out).toContain("\r\nCALSCALE:GREGORIAN\r\n");
    expect(out).toContain("\r\nMETHOD:PUBLISH\r\n");
    expect(out).toContain(`\r\nX-WR-CALNAME:${brand.calendarName}\r\n`);
    expect(out).toContain("\r\nX-WR-TIMEZONE:Asia/Seoul\r\n");
    expect(out.endsWith("END:VCALENDAR\r\n")).toBe(true);
    expect(out.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
  });
  it("writes one all-day VEVENT with exclusive DTEND and UTC DTSTAMP", () => {
    const out = unfold(buildCalendar([ev()]));
    expect(out).toContain(
      "BEGIN:VEVENT\r\nUID:abc@stvision-mindmap\r\nDTSTAMP:20261129T030405Z\r\nDTSTART;VALUE=DATE:20261129\r\nDTEND;VALUE=DATE:20261201\r\n",
    );
    expect(out).toContain("\r\nSUMMARY:[팀] 기획안\r\nDESCRIPTION:상태: 예정\r\nEND:VEVENT\r\n");
  });
  it("escapes summary and description", () => {
    const out = unfold(buildCalendar([ev({ summary: "a,b;c\\d\ne", description: "상태: 완료\n담당: 김, 이" })]));
    expect(out).toContain("SUMMARY:a\\,b\\;c\\\\d\\ne\r\n");
    expect(out).toContain("DESCRIPTION:상태: 완료\\n담당: 김\\, 이\r\n");
  });
  it("an empty calendar is still valid", () => {
    const out = buildCalendar([]);
    expect(out).toContain("BEGIN:VCALENDAR");
    expect(out).not.toContain("BEGIN:VEVENT");
  });
});
