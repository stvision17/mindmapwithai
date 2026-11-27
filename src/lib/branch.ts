/** Stable 1..6 branch-hue index for an id/name (project & map identity colours). */
export function branchFor(seed: string): number {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return (h % 6) + 1;
}
