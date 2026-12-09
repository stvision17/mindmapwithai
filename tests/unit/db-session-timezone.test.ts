import { describe, expect, it } from "vitest";
import { createPool } from "@/server/db/client";

describe("createPool", () => {
  it("runs every session in UTC, so defaultNow()/now() match the UTC the app reads", async () => {
    const pool = createPool("postgres://u:p@127.0.0.1:1/none");
    expect((pool as unknown as { options: { options?: string } }).options.options).toContain("TimeZone=UTC");
    await pool.end();
  });
});
