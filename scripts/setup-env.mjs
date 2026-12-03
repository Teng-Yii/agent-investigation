import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
const root = process.cwd();
try {
  const template = await readFile(resolve(root, ".env.example"), "utf8");
  await writeFile(resolve(root, ".env"), template, { flag: "wx", mode: 0o600 });
  console.log(
    "Created .env. In your local editor, set only the credential variables named in your model catalog. See 项目笔记/03-本地部署与快速开始.md.",
  );
} catch (error) {
  if (error.code === "EEXIST")
    console.log(".env already exists; left unchanged.");
  else {
    console.error(
      "Cannot create .env; check the template and directory permissions.",
    );
    process.exitCode = 1;
  }
}
