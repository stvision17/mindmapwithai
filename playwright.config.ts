import { defineConfig, devices } from "@playwright/test";

const E2E_PORT = 9194;

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: "**/*.spec.ts",
  fullyParallel: true,
  // one server and one DB for all workers: more than 4 on this PC (12 by default) makes the tests time out en masse.
  // `--workers=<n>` on the command line still overrides it.
  workers: 4,
  // 4 workers share one server; heavy meeting tests (ffmpeg, AI loops) can stretch a page load past the 5 s default.
  expect: { timeout: 10_000 },
  reporter: "list",
  globalSetup: "./tests/e2e/global-setup.ts",
  globalTeardown: "./tests/e2e/global-teardown.ts",
  use: { baseURL: `http://localhost:${E2E_PORT}`, trace: "retain-on-failure" },
  projects: [
    {
      name: "desktop",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    {
      name: "tablet-landscape",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 }, hasTouch: true },
    },
    {
      name: "tablet-portrait",
      use: { ...devices["Desktop Chrome"], viewport: { width: 800, height: 1280 }, hasTouch: true },
    },
  ],
  webServer: {
    command: "npx next build && node --import tsx server.ts", // same launch form as start:prod
    url: `http://localhost:${E2E_PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 300_000,
    env: {
      ENV_FILE: ".env.e2e",
      PORT: String(E2E_PORT),
      NODE_ENV: "production",
      NEXT_DIST_DIR: ".next-e2e",
    },
  },
});
