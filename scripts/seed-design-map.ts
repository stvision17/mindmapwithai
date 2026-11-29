import path from "node:path";
import { config as loadEnv } from "dotenv";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "../src/server/db/schema";
import { createPool, type DB } from "../src/server/db/client";
import { BOT_USERNAME } from "../src/server/services/bot";
import { seedDesignMap } from "./seedDesignMap";

loadEnv({ path: path.resolve(process.cwd(), process.env.ENV_FILE ?? ".env") });

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const owner = arg("--owner");
  if (!owner) {
    console.error("사용법: npm run seed-design-map -- --owner <username> [--outline <path>]");
    process.exit(1);
  }
  const outlinePath = path.resolve(process.cwd(), arg("--outline") ?? "docs/design-map/outline.md");
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const pool = createPool(process.env.DATABASE_URL);
  try {
    const db = drizzle(pool, { schema }) as unknown as DB;
    const r = await seedDesignMap(db, { ownerUsername: owner, outlinePath });
    console.log(r.created ? "설계 맵을 만들었습니다." : "설계 맵이 이미 있습니다.");
    console.log(`/maps/${r.mapId}`);
    if (!r.botAdded) {
      console.warn(`경고: '${BOT_USERNAME}' 계정이 없어 편집자로 초대하지 못했습니다. create-bot을 먼저 실행한 뒤 이 명령을 다시 실행하세요.`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
