import { parseOutline } from "@/lib/mindmap/outline";
import type { AiClient, AiRequest, AiSearchRequest, AiSearchResult } from "./client";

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
