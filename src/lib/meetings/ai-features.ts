/** AI features that only exist for meetings (회의록). */
export const MEETING_AI_FEATURES: readonly string[] = ["meeting_interim", "meeting_final", "meeting_terms", "meeting_complete"];

/** Model rows for /admin/ai: the meeting rows are hidden while meetings ship dark (M-2). */
export function visibleModelFeatures(defaultModels: Record<string, string>, meetingsEnabled: boolean): string[] {
  const all = Object.keys(defaultModels);
  return meetingsEnabled ? all : all.filter((f) => !MEETING_AI_FEATURES.includes(f));
}
