import { parseOutline } from "@/lib/mindmap/outline";
import type { AiClient, AiRequest } from "./client";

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
  };
}
