import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { E2E_PG_DIR, winPgCtl } from "./global-setup";

export default async function globalTeardown() {
  if (process.platform === "win32") {
    try {
      execFileSync(winPgCtl(), ["stop", "-m", "fast", "-w", "-D", E2E_PG_DIR], { stdio: "ignore" });
    } catch {
      /* already stopped */
    }
  } else {
    await globalThis.__e2ePg?.stop();
  }
  globalThis.__e2ePg = undefined;
  await fs.rm(E2E_PG_DIR, { recursive: true, force: true });
}
