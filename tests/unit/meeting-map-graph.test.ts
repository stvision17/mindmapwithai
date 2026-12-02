import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

/**
 * Carry-in d: everything that calls editMap stays in the server.ts module graph. Next bundles
 * src/app and src/components with its own copy of Yjs, so none of them may reach the meeting AI
 * or the map writer, not even transitively. Type-only imports are erased and do not count.
 */
const ROOT = process.cwd();
const SRC = path.join(ROOT, "src");
const FORBIDDEN = ["src/server/meetings/ai.ts", "src/server/meetings/map-writer.ts", "src/server/meetings/map-complete.ts"].map((f) => path.join(ROOT, f));
const EXTS = [".ts", ".tsx", ".js", ".mjs"];

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p));
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Value import specifiers of a source file (`import type` / `export type` are skipped). */
export function valueImports(code: string): string[] {
  const noComments = code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  const specs: string[] = [];
  const statements = /(?:^|[;\n])\s*(import|export)\s+(type\s+)?([^;]*?)\s*from\s*["']([^"']+)["']/g;
  for (const m of noComments.matchAll(statements)) if (!m[2]) specs.push(m[4]);
  for (const m of noComments.matchAll(/(?:^|[;\n])\s*import\s*["']([^"']+)["']/g)) specs.push(m[1]);
  for (const m of noComments.matchAll(/\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g)) specs.push(m[1]);
  return specs;
}

function resolveSpec(from: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = path.join(SRC, spec.slice(2));
  else if (spec.startsWith(".")) base = path.resolve(path.dirname(from), spec);
  else return null; // a package
  for (const c of [base, ...EXTS.map((e) => base + e), ...EXTS.map((e) => path.join(base, `index${e}`))]) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

function reaches(start: string, targets: string[]): string[] | null {
  const seen = new Map<string, string | null>([[start, null]]);
  const queue = [start];
  while (queue.length) {
    const cur = queue.shift()!;
    if (targets.includes(cur)) {
      const chain: string[] = [];
      for (let c: string | null = cur; c; c = seen.get(c) ?? null) chain.unshift(path.relative(ROOT, c));
      return chain;
    }
    for (const spec of valueImports(fs.readFileSync(cur, "utf8"))) {
      const next = resolveSpec(cur, spec);
      if (next && !seen.has(next)) {
        seen.set(next, cur);
        queue.push(next);
      }
    }
  }
  return null;
}

describe("meeting map module graph", () => {
  it("no file under src/app or src/components reaches the meeting AI or the map writer", () => {
    const starts = [...listFiles(path.join(SRC, "app")), ...listFiles(path.join(SRC, "components"))];
    expect(starts.length).toBeGreaterThan(20);
    const bad = starts.map((s) => reaches(s, FORBIDDEN)).filter((c): c is string[] => !!c);
    expect(bad).toEqual([]);
  });

  it("the walker follows transitive value imports (server.ts does reach both)", () => {
    expect(reaches(path.join(ROOT, "server.ts"), [FORBIDDEN[0]])).not.toBeNull();
    expect(reaches(path.join(ROOT, "server.ts"), [FORBIDDEN[1]])).not.toBeNull();
  });

  it("type-only imports are not edges; inline and side-effect imports are", () => {
    expect(
      valueImports(
        [
          'import type { A } from "@/x";',
          'export type { B } from "./y";',
          'import { type C, d } from "./z";',
          'import "./side";',
          'export { e } from "./e";',
          'const f = await import("./lazy");',
          '// import { g } from "./commented";',
        ].join("\n"),
      ),
    ).toEqual(["./z", "./e", "./side", "./lazy"]);
  });
});
