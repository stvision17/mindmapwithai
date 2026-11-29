import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(__dirname, "src") } },
  test: {
    include: ["tests/unit/**/*.test.ts", "tests/services/**/*.test.ts"],
    environment: "node",
    // Every service test file boots its own PGlite (WASM Postgres) and runs all migrations.
    // With one worker per core they starve each other past the 5 s default timeout; 4
    // workers keep the full suite reliable at about the same wall time.
    maxWorkers: 4,
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
