export type Theme = "white" | "dark" | "mix";

/** Any stored or unknown value (including the retired `default` and `kids`) becomes a valid theme. */
export function normalizeTheme(v: unknown): Theme {
  return v === "dark" || v === "mix" ? v : "white";
}
