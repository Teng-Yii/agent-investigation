import { afterEach, expect, test } from "vitest";
import {
  mkdtemp,
  mkdir,
  copyFile,
  writeFile,
  readFile,
  readdir,
  symlink,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "agent-prune-"));
  roots.push(root);
  await mkdir(join(root, "scripts"));
  await mkdir(join(root, "packages/investigation/src"), { recursive: true });
  await copyFile(
    "scripts/prune-build.mjs",
    join(root, "scripts/prune-build.mjs"),
  );
  return {
    root,
    src: join(root, "packages/investigation/src"),
    out: join(root, "packages/investigation/dist"),
    run: () =>
      execFileSync(process.execPath, [join(root, "scripts/prune-build.mjs")], {
        stdio: "pipe",
      }),
  };
}
test("build pruning removes only outputs of deleted sources and leaves active files, unrelated files and linked directories intact", async () => {
  const f = await fixture();
  await mkdir(f.out);
  await writeFile(join(f.src, "kept.ts"), "export {};");
  for (const name of [
    "kept.js",
    "kept.js.map",
    "kept.d.ts",
    "gone.js",
    "gone.js.map",
    "gone.d.ts",
    "note.txt",
  ])
    await writeFile(join(f.out, name), name);
  const external = join(f.root, "external");
  await mkdir(external);
  await writeFile(join(external, "orphan.js"), "keep linked content");
  await symlink(external, join(f.out, "linked"));
  f.run();
  expect((await readdir(f.out)).sort()).toEqual([
    "kept.d.ts",
    "kept.js",
    "kept.js.map",
    "linked",
    "note.txt",
  ]);
  expect(await readFile(join(external, "orphan.js"), "utf8")).toBe(
    "keep linked content",
  );
});
test("a symlinked output root is rejected before touching its target", async () => {
  const f = await fixture();
  const external = join(f.root, "external");
  await mkdir(external);
  await writeFile(join(external, "orphan.js"), "must remain");
  await symlink(external, f.out);
  expect(f.run).toThrow(/Refuse to prune a linked build directory/);
  expect(await readFile(join(external, "orphan.js"), "utf8")).toBe(
    "must remain",
  );
});
