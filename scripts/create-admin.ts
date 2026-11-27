import path from "node:path";
import { config as loadEnv } from "dotenv";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "../src/server/db/schema";
import type { DB } from "../src/server/db/client";
import { createAuth } from "../src/server/auth/auth";
import { createActiveUser } from "../src/server/services/accounts";

loadEnv({ path: path.resolve(process.cwd(), process.env.ENV_FILE ?? ".env") });

/** Reads a line from the terminal without echoing the typed characters. */
function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      reject(new Error("비밀번호는 터미널(TTY)에서 직접 입력해야 합니다"));
      return;
    }
    process.stdout.write(prompt);
    let buf = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          resolve(buf);
          return;
        }
        if (ch === "\u0003") {
          stdin.setRawMode(false);
          process.stdout.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function main() {
  const [username, nickname] = process.argv.slice(2);
  if (!username || !nickname) {
    console.error("사용법: npm run create-admin -- <username> <nickname>");
    process.exit(1);
  }
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");

  const password = await readHidden("비밀번호: ");
  const confirm = await readHidden("비밀번호 확인: ");
  if (password !== confirm) {
    console.error("비밀번호가 일치하지 않습니다");
    process.exit(1);
  }

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const db = drizzle(pool, { schema }) as unknown as DB;
    const r = await createActiveUser(db, createAuth(db), { username, nickname, password }, { role: "admin" });
    console.log(`관리자 계정을 만들었습니다: ${username} (${r.userId})`);
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
