import { access, readdir, lstat, unlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";

// Run only after a successful tsc build. Never touch runtime data or symlinks.
const source = fileURLToPath(
  new URL("../packages/investigation/src/", import.meta.url),
);
const output = resolve(
  fileURLToPath(new URL("../packages/investigation/dist/", import.meta.url)),
);
if ((await lstat(output)).isSymbolicLink())
  throw Error("Refuse to prune a linked build directory");
const exists = async (file) =>
  access(file).then(
    () => true,
    () => false,
  );
async function prune(relative = "") {
  for (const item of await readdir(join(output, relative), {
    withFileTypes: true,
  })) {
    const name = join(relative, item.name);
    if (item.isDirectory()) await prune(name);
    else if (item.isFile() && /(?:\.js\.map|\.d\.ts|\.js)$/.test(name)) {
      const stem = name.replace(/(?:\.js\.map|\.d\.ts|\.js)$/, "");
      if (
        !(await exists(join(source, stem + ".ts"))) &&
        !(await exists(join(source, stem + ".tsx")))
      )
        await unlink(join(output, name));
    }
  }
}
await prune();
