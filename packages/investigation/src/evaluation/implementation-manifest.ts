import { readFile, readdir, lstat, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);
const hash = (v: string | Buffer) =>
  createHash("sha256").update(v).digest("hex");
export interface ImplementationManifest {
  version: 1;
  sourceCommit: string | null;
  sourceDirty: boolean | null;
  contentHash: string;
  files: { path: string; sha256: string }[];
  compiledAvailable: boolean;
}
/** Fixed code/config allowlist. Never reads environment files or follows symlinks. */
export async function captureImplementation(
  root: string,
): Promise<ImplementationManifest> {
  const rootReal = await realpath(root);
  const files: { path: string; sha256: string }[] = [];
  async function scan(path: string, optional = false) {
    let st;
    try {
      st = await lstat(path);
    } catch (e) {
      if (optional && (e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    const targetReal = await realpath(path);
    if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep))
      throw Error("Implementation symlink or path escape refused");
    if (st.isSymbolicLink()) throw Error("Implementation symlink refused");
    if (st.isDirectory()) {
      for (const entry of (await readdir(path)).sort())
        await scan(join(path, entry));
    } else if (
      /\.(ts|tsx|js|mjs|css|json|ya?ml|sql)$/.test(path) &&
      !path.endsWith(".map")
    )
      files.push({
        path: relative(root, path).replaceAll("\\", "/"),
        sha256: hash(await readFile(path)),
      });
  }
  const sourcePaths = [
    "packages/investigation/src",
    "packages/investigation/demo",
    "packages/investigation/migrations",
    "profiles/investigation.patch.yml",
    "profiles/context-native.patch.yml",
    "profiles/context-billion.patch.yml",
    "package.json",
    "package-lock.json",
  ];
  for (const path of [...sourcePaths, "packages/investigation/dist"])
    await scan(join(root, path), true);
  files.sort((a, b) => a.path.localeCompare(b.path));
  let sourceCommit: string | null = null,
    sourceDirty: boolean | null = null;
  try {
    sourceCommit = (
      await exec("git", ["rev-parse", "HEAD"], { cwd: root })
    ).stdout.trim();
    sourceDirty = Boolean(
      (
        await exec(
          "git",
          [
            "status",
            "--porcelain",
            "--untracked-files=normal",
            "--",
            ...sourcePaths,
          ],
          { cwd: root },
        )
      ).stdout.trim(),
    );
  } catch {}
  return {
    version: 1,
    sourceCommit,
    sourceDirty,
    contentHash: hash(JSON.stringify(files)),
    files,
    compiledAvailable: files.some((f) =>
      f.path.startsWith("packages/investigation/dist/"),
    ),
  };
}
