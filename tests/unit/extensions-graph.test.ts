import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Shared screens reach external-storage code only through src/extensions (the slots), so the public build can
 * fill the slots differently (spec 2026-12-17-public-private-split, 4.4b).
 */
const ROOT = process.cwd();
const SHARED = ["src/components/meetings", "src/components/mindmap", "src/app/(app)", "src/server/meetings"];
const BANNED = [
  "src/server/storage/google.ts",
  "src/server/storage/personal.ts",
  "src/server/storage/connect.ts",
  "src/server/storage/project.ts",
  "src/server/storage/connections.ts",
  "src/components/storage/",
  "src/components/projects/StorageCard.tsx",
  "src/app/(app)/settings/StorageSection.tsx",
];

function listFiles(dir: string): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) return listFiles(rel);
    return /\.(ts|tsx)$/.test(e.name) ? [rel] : [];
  });
}

/** Value import specifiers (type-only imports are erased and do not count). */
function valueImports(code: string): string[] {
  const noComments = code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  const out: string[] = [];
  for (const m of noComments.matchAll(/(?:^|[;\n])\s*(import|export)\s+(type\s+)?([^;]*?)\s*from\s*["']([^"']+)["']/g)) if (!m[2]) out.push(m[4]);
  return out;
}

function resolve(from: string, spec: string): string | null {
  if (spec.startsWith("@/")) return `src/${spec.slice(2)}`;
  if (spec.startsWith(".")) return path.posix.join(path.posix.dirname(from), spec);
  return null;
}

function directImports(): string[] {
  const hits: string[] = [];
  for (const dir of SHARED)
    for (const f of listFiles(dir)) {
      if (f.startsWith("src/app/(app)/settings/StorageSection")) continue; // the section itself is private
      for (const spec of valueImports(fs.readFileSync(path.join(ROOT, f), "utf8"))) {
        const target = resolve(f, spec);
        if (target && BANNED.some((b) => (b.endsWith("/") ? target.startsWith(b) : target === b || `${target}.ts` === b || `${target}.tsx` === b)))
          hits.push(`${f} -> ${spec}`);
      }
    }
  return hits;
}

describe("extension slots", () => {
  it("shared screens reach storage connectors only through src/extensions", () => {
    expect(directImports()).toEqual([]);
  });
});
