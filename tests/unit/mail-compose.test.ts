import { describe, expect, it } from "vitest";
import {
  appLink,
  buildSubject,
  composeDigest,
  composeInvite,
  composeMeetingReport,
  composeSignup,
  escapeHtml,
  SUBJECT_MAX,
  SUBJECT_PREFIX,
} from "@/server/mail/compose";
import { isValidContactEmail } from "@/lib/email";

const BASE = "https://mind.example.com/";

describe("mail compose", () => {
  it("escapes HTML special characters", () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
  });

  it("subject: prefix, single line, no control characters (header injection)", () => {
    const s = composeInvite(BASE, { inviter: "철수", targetKind: "map", targetId: "m1", targetName: "a\r\nBcc: x@y" }).subject;
    expect(s.startsWith(SUBJECT_PREFIX)).toBe(true);
    expect(s).not.toMatch(/[\r\n]/);
    expect(s).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(s).toBe(`${SUBJECT_PREFIX}철수님이 a Bcc: x@y에 초대했어요`);
    expect(buildSubject("x\u0000\u0007\u001b\u007f y\tz")).toBe(`${SUBJECT_PREFIX}x y z`);
  });

  it("subject is at most 120 code points including the prefix, cut with …", () => {
    const s = buildSubject("가".repeat(300));
    expect([...s].length).toBe(SUBJECT_MAX);
    expect(s.endsWith("…")).toBe(true);
    // surrogate pairs are never split
    const e = buildSubject("😀".repeat(200));
    expect([...e].length).toBe(SUBJECT_MAX);
    expect(e).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    expect(buildSubject("짧은 제목")).toBe(`${SUBJECT_PREFIX}짧은 제목`);
  });

  it("links use the base URL without a doubled slash and encode ids", () => {
    expect(appLink(BASE, "maps", "a/b c")).toBe("https://mind.example.com/maps/a%2Fb%20c");
    expect(appLink("http://x///", "schedule")).toBe("http://x/schedule");
  });

  it("invite: sentence, project / map link, escaped html", () => {
    const p = composeInvite(BASE, { inviter: "<b>영희</b>", targetKind: "project", targetId: "p1", targetName: "기획 & 운영" });
    expect(p.subject).toBe(`${SUBJECT_PREFIX}<b>영희</b>님이 기획 & 운영에 초대했어요`);
    expect(p.text).toContain("https://mind.example.com/projects/p1");
    expect(p.html).toContain("&lt;b&gt;영희&lt;/b&gt;님이 기획 &amp; 운영에 초대했어요");
    expect(p.html).not.toContain("<b>영희");
    const m = composeInvite(BASE, { inviter: "a", targetKind: "map", targetId: "m9", targetName: "맵" });
    expect(m.text).toContain("https://mind.example.com/maps/m9");
  });

  it("digest lists [프로젝트] 제목 (시작–끝) and links /schedule", () => {
    const d = composeDigest(BASE, "2026-11-30", [
      { projectName: "P<1>", title: "출시", startDate: "2026-11-30", endDate: "2026-12-02" },
      { projectName: "Q", title: "검토", startDate: "2026-11-28", endDate: "2026-11-30" },
    ]);
    expect(d.subject.startsWith(SUBJECT_PREFIX)).toBe(true);
    expect(d.text).toContain("[P<1>] 출시 (2026-11-30–2026-12-02)");
    expect(d.text).toContain("[Q] 검토 (2026-11-28–2026-11-30)");
    expect(d.text).toContain("https://mind.example.com/schedule");
    expect(d.html).toContain("[P&lt;1&gt;] 출시");
  });

  it("meeting report and signup sentences", () => {
    const r = composeMeetingReport(BASE, { meetingId: "mt1", title: "주간\n회의" });
    expect(r.subject).toBe(`${SUBJECT_PREFIX}회의 「주간 회의」 보고서가 완성됐어요`);
    expect(r.text).toContain("https://mind.example.com/meetings/mt1");
    const s = composeSignup(BASE, { nickname: "새사람", username: "newbie" });
    expect(s.subject).toBe(`${SUBJECT_PREFIX}새 가입 신청: 새사람 (newbie)`);
    expect(s.text).toContain("https://mind.example.com/admin");
  });

  it("contact address shape", () => {
    expect(isValidContactEmail("a.b@c.co")).toBe(true);
    for (const bad of ["a@b", "a b@c.d", "a@b,c.d", '"a"@b.c', "a@b.c\r\nBcc: x@y.z", "<a@b.c>", "a:b@c.d", ""]) {
      expect(isValidContactEmail(bad)).toBe(false);
    }
    expect(isValidContactEmail(`${"a".repeat(245)}@b.co`)).toBe(true); // 251
    expect(isValidContactEmail(`${"a".repeat(250)}@b.co`)).toBe(false); // 256
  });
});
