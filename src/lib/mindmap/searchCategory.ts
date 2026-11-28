/** Categories of 가지 늘리기 web search (keys 1–5 in the ready dialog, in this order). */
export const SEARCH_CATEGORIES = ["news", "paper", "blog", "sns", "all"] as const;
export type SearchCategory = (typeof SEARCH_CATEGORIES)[number];

export const SEARCH_CATEGORY_LABELS: Record<SearchCategory, string> = {
  news: "뉴스",
  paper: "논문",
  blog: "블로그",
  sns: "SNS",
  all: "ALL",
};

export const isSearchCategory = (v: unknown): v is SearchCategory =>
  typeof v === "string" && (SEARCH_CATEGORIES as readonly string[]).includes(v);

/**
 * The category a node's text names ("뉴스", "논문", "블로그", "SNS"; the earliest one wins),
 * else `all`.
 */
export function categoryFromText(text: string): SearchCategory {
  let best: SearchCategory = "all";
  let at = Infinity;
  for (const c of SEARCH_CATEGORIES) {
    if (c === "all") continue;
    const label = SEARCH_CATEGORY_LABELS[c];
    const i = c === "sns" ? text.toUpperCase().indexOf(label) : text.indexOf(label);
    if (i >= 0 && i < at) {
      at = i;
      best = c;
    }
  }
  return best;
}
