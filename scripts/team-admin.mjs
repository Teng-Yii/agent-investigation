import { createInterface } from "node:readline/promises";
import { openTeamDatabase } from "./team-database.mjs";
import { TeamAuth } from "../packages/investigation/dist/team/auth.js";
if (!process.stdin.isTTY)
  throw Error(
    "Run interactively in your terminal; do not pass passwords as arguments",
  );
const rl = createInterface({ input: process.stdin, output: process.stdout });
const username = await rl.question("管理员账号: "),
  name = await rl.question("显示姓名: ");
rl.close();
async function secret(prompt) {
  process.stdout.write(prompt);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  let value = "";
  return new Promise((resolve, reject) => {
    const read = (chunk) => {
      for (const c of chunk.toString()) {
        if (c === "\u0003") {
          cleanup();
          reject(Error("Cancelled"));
          return;
        }
        if (c === "\r" || c === "\n") {
          cleanup();
          resolve(value);
          return;
        }
        if (c === "\u007f") value = value.slice(0, -1);
        else if (c >= " ") value += c;
      }
    };
    const cleanup = () => {
      process.stdin.off("data", read);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write("\n");
    };
    process.stdin.on("data", read);
  });
}
const password = await secret("初始密码（不回显，至少 12 位）: "),
  confirm = await secret("重复密码: ");
if (password !== confirm) throw Error("Passwords do not match");
const db = await openTeamDatabase();
try {
  await new TeamAuth(db.pool).bootstrap(username, name, password);
  console.log("管理员已初始化。");
} finally {
  await db.close();
}
