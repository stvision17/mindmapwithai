import { parseOutline } from "@/lib/mindmap/outline";
import type { AiClient, AiRequest, AiSearchRequest, AiSearchResult } from "./client";

const EMPTY_DELTA = { add: [], rewrite: [], remove: [], flags: [] };

/**
 * Meeting minutes (AI_FAKE=1):
 * - interim: a fixed report, plus one branch `테스트 주제 <n>` under the root (n = the topics already in the map
 *   + 1), flagged "테스트 확인", covering lines 1–1.
 * - final: a fixed report, a review with one `fix` (the first word of line 1 → "<word>(수정)") and a delta that
 *   rewrites `테스트 주제 1` to `테스트 주제 1 (정리)` (ids and `seen` from the outline in the prompt). When line 1
 *   has a speaker label (`[mm:ss 화자1]`), it also adds `<label> 발언` under the root (naming speakers renames it).
 * - final also lists one schedule `테스트 일정` on the meeting date (the `Meeting date:` line of the prompt), line 1.
 * - final also lists one term `테스트` → `테스트(용어)` (🟣 용어 검토) when the transcript contains 테스트.
 * - the merge of a long meeting's parts: the fixed final report.
 * - map completion (meeting_complete): a category `테스트 분류` under the root, and the first `(ai)` line of the
 *   outline moved under it.
 */
function fakeMeeting(feature: "meeting_interim" | "meeting_final", prompt: string): unknown {
  const outline = /<map>\n([\s\S]*?)\n<\/map>/.exec(prompt)?.[1] ?? "";
  const lines = outline
    .split("\n")
    .map((l) => /^\s*\[([^\]]+)\] \((ai|사람)\) (.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m);
  if (feature === "meeting_interim") {
    const root = lines[0]?.[1];
    const n = lines.filter((m) => /^테스트 주제 \d+/.test(m[3])).length + 1;
    return {
      report: { summary: ["테스트 중간 요약"], decisions: ["테스트 결정"], todos: [{ task: "테스트 할 일" }] },
      delta: root
        ? { ...EMPTY_DELTA, add: [{ ref: "t", parent: root, text: `테스트 주제 ${n}`, lines: { from: 1, to: 1 }, flag: "테스트 확인" }] }
        : EMPTY_DELTA,
    };
  }
  const report = { summary: ["테스트 최종 요약"], decisions: ["테스트 결정"], todos: [{ task: "테스트 할 일" }] };
  if (prompt.includes("<part_reports>")) return { report };
  const first = /^1\. \[[^\]]*\] (\S+)/m.exec(prompt)?.[1];
  const topic = lines.find((m) => m[3] === "테스트 주제 1");
  const speaker = /^1\. \[\d+:\d+ (화자\d+)\]/m.exec(prompt)?.[1];
  const root = lines[0]?.[1];
  const meetingDay = /Meeting date: (\d{4}-\d{2}-\d{2})/.exec(prompt)?.[1];
  // the transcript block only: the report and map blocks hold 테스트 too
  const transcript = /<transcript>\n([\s\S]*?)\n<\/transcript>/.exec(prompt)?.[1] ?? "";
  return {
    report,
    schedules: first && meetingDay ? [{ title: "테스트 일정", startDate: meetingDay, line: 1 }] : [],
    terms: transcript.includes("테스트") ? [{ from: "테스트", to: "테스트(용어)", reason: "테스트 용어" }] : [],
    review: first ? [{ kind: "fix", line: 1, original: first, suggestion: `${first}(수정)`, reason: "테스트 수정" }] : [],
    delta: {
      ...EMPTY_DELTA,
      rewrite: topic ? [{ id: topic[1], seen: "테스트 주제 1", text: "테스트 주제 1 (정리)" }] : [],
      add: speaker && root ? [{ ref: "s", parent: root, text: `${speaker} 발언`, lines: { from: 1, to: 1 } }] : [],
    },
  };
}

/**
 * Deterministic stand-in used when AI_FAKE=1 (e2e): no network, no CLI. Answers are
 * derived from the prompt so previews and "apply" can be checked end to end.
 */
export function createFakeAiClient(): AiClient {
  return {
    async generate<T>(req: AiRequest<T>): Promise<T> {
      req.onUsage?.({ model: req.model, inputTokens: req.prompt.length, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 });
      const map = /<map[^>]*>\n([\s\S]*?)\n<\/map>/.exec(req.prompt)?.[1] ?? "";
      let answer: unknown;
      switch (req.feature) {
        case "expand": {
          const n = Number(/Suggest (\d+)/.exec(req.prompt)?.[1] ?? 5);
          answer = { ideas: Array.from({ length: n }, (_, i) => `AI 아이디어 ${i + 1}`) };
          break;
        }
        case "organize": {
          // Long text (split prompt): one item per line or sentence, titled "요약: " plus the
          // first 8 characters of the text.
          const long = /<long_text>\n([\s\S]*?)\n<\/long_text>/.exec(req.prompt)?.[1];
          if (long !== undefined) {
            const parts = long
              .split(/\n+|(?<=[.!?。])\s+/)
              .map((t) => t.trim())
              .filter(Boolean);
            answer = { title: `요약: ${long.trim().slice(0, 8)}`, items: parts.map((text) => ({ depth: 0, text })) };
            break;
          }
          // Everything under one new group label, original order kept; labels over 20
          // characters are shortened to their first 10 plus "…".
          const items = parseOutline(map)
            .slice(1)
            .map((i) => {
              const m = /^\[(n\d+)\]\s?(.*)$/.exec(i.text);
              const text = m?.[2] ?? i.text;
              return { depth: i.depth, ref: m?.[1], text: text.length > 20 ? `${text.slice(0, 10)}…` : text };
            });
          answer = { items: [{ depth: 0, text: "AI 묶음" }, ...items] };
          break;
        }
        case "reduce": {
          // Merges every pair of neighbouring siblings into one "A·B 통합" node (refs in pair
          // order); a lone last sibling is kept. Children follow their own item.
          const lines = parseOutline(map)
            .slice(1)
            .map((i) => {
              const m = /^\[(n\d+)\]\s?(.*)$/.exec(i.text);
              return { depth: i.depth - 1, ref: m?.[1] ?? "", text: m?.[2] ?? i.text };
            });
          const items: { depth: number; text: string; refs: string[] }[] = [];
          const taken = new Set<number>();
          lines.forEach((l, k) => {
            if (taken.has(k)) return;
            const next = lines.findIndex((o, j) => j > k && o.depth <= l.depth);
            const partner = next >= 0 && lines[next].depth === l.depth && !taken.has(next) ? next : -1;
            if (partner >= 0) {
              taken.add(partner);
              items.push({ depth: l.depth, text: `${l.text}·${lines[partner].text} 통합`, refs: [l.ref, lines[partner].ref] });
            } else items.push({ depth: l.depth, text: l.text, refs: [l.ref] });
          });
          answer = { items };
          break;
        }
        case "summarize":
          answer = { summary: `가짜 요약: ${parseOutline(map)[0]?.text ?? ""}` };
          break;
        case "document":
          answer = { markdown: `# ${parseOutline(map)[0]?.text ?? "맵"}\n\n가짜 문서입니다.` };
          break;
        case "meeting_interim":
        case "meeting_final":
          answer = fakeMeeting(req.feature, req.prompt);
          break;
        case "meeting_complete": {
          const lines = map
            .split("\n")
            .map((l) => /^\s*\[([^\]]+)\] \((ai|사람)\) (.*)$/.exec(l))
            .filter((m): m is RegExpExecArray => !!m);
          const root = lines[0]?.[1];
          const firstAi = lines.find((m) => m[2] === "ai")?.[1];
          answer = {
            addCategory: root ? [{ ref: "c", parent: root, text: "테스트 분류" }] : [],
            move: root && firstAi ? [{ id: firstAi, parent: "c" }] : [],
            merge: [],
            rename: [],
            reorder: [],
          };
          break;
        }
        case "meeting_terms": {
          // the first 5 distinct word tokens (2+ letters or digits) of the <material> block
          const material = /<material>([\s\S]*?)<\/material>/.exec(req.prompt)?.[1] ?? "";
          answer = { terms: [...new Set(material.split(/\s+/).filter((t) => /^[A-Za-z0-9가-힣]{2,}$/.test(t)))].slice(0, 5) };
          break;
        }
        default:
          answer = { ok: true };
      }
      return req.schema.parse(answer);
    },
    /**
     * Web search stand-in. Idea k (1-based) cites https://example.com/news/k when k % 3 == 1,
     * a URL missing from the "search results" when k % 3 == 2, and a javascript: URL when
     * k % 3 == 0, so the server's URL checks are exercised end to end. Same ideas for every
   * category except SNS (fewer).
     */
    async search<T>(req: AiSearchRequest<T>): Promise<AiSearchResult<T>> {
      req.onUsage?.({ model: req.model, inputTokens: req.prompt.length, outputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0, webSearches: 2 });
      // SNS answers with only 2 ideas, so the dialog's "SNS 결과가 적어요" note can be checked.
      const asked = Number(/suggest (\d+)/.exec(req.prompt)?.[1] ?? 5);
      const n = req.category === "sns" ? Math.min(2, asked) : asked;
      const node = /<node_path>(?:.* > )?([^<]*)<\/node_path>/.exec(req.prompt)?.[1] ?? "";
      const ideas = Array.from({ length: n }, (_, i) => {
        const k = i + 1;
        const url = k % 3 === 1 ? `https://example.com/news/${k}` : k % 3 === 2 ? `https://not-in-results.example/${k}` : `javascript:alert(${k})`;
        return { text: `${node} 검색 결과 ${k}`, url };
      });
      return {
        output: req.schema.parse({ ideas }),
        resultUrls: Array.from({ length: n }, (_, i) => `https://example.com/news/${i + 1}`),
        searches: 2,
      };
    },
  };
}
