/**
 * Node box metrics shared by the editor (`components/mindmap/nodeVisuals.ts`) and the
 * server-side PDF export. Pure data: no DOM, no React.
 */

/** Base metrics in CSS px at a 16px root; scaled by the root font size (1 at the default 16px). */
export const BASE = {
  height: 44,
  rootHeight: 58,
  vGap: 14,
  hGap: 64,
  minWidth: 64,
  maxWidth: 260,
  rootMinWidth: 120,
  rootMaxWidth: 320,
};

export function nodeTypography(depth: number): { size: number; weight: number; padX: number } {
  if (depth === 0) return { size: 18, weight: 700, padX: 24 };
  if (depth === 1) return { size: 15, weight: 600, padX: 16 };
  return { size: 15, weight: 500, padX: 14 };
}

/** Extra box width (px at scale 1) reserved for each item drawn next to the text. */
export const NODE_EXTRA = { emoji: 30, icon: 25, checkbox: 28, image: 42, note: 24, link: 24, path: 24, file: 24 } as const;

/** Added to the measured text width: rounding and sub-pixel differences between measuring and drawing. */
export const TEXT_SLACK = 6;
