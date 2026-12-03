import { test, expect } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureImplementation } from "../../packages/investigation/src/evaluation/implementation-manifest";
test("manifest changes with implementation but never reads env or unrelated documents", async () => {
  const dir = await mkdtemp(join(tmpdir(), "manifest-"));
  try {
    await mkdir(join(dir, "packages/investigation/src/tasks"), {
      recursive: true,
    });
    await writeFile(
      join(dir, "packages/investigation/src/tasks/brief.ts"),
      "prompt-v1",
    );
    await writeFile(join(dir, ".env"), "SYNTHETIC_SECRET=never-read");
    const a = await captureImplementation(dir);
    await writeFile(join(dir, ".env"), "different-secret");
    await writeFile(join(dir, "README.md"), "different docs");
    expect((await captureImplementation(dir)).contentHash).toBe(a.contentHash);
    await writeFile(
      join(dir, "packages/investigation/src/tasks/brief.ts"),
      "prompt-v2",
    );
    expect((await captureImplementation(dir)).contentHash).not.toBe(
      a.contentHash,
    );
    expect(JSON.stringify(a)).not.toContain("never-read");
    expect(a.sourceCommit).toBeNull();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("source symlinks cannot fingerprint files outside the allowed tree", async () => {
  const dir = await mkdtemp(join(tmpdir(), "manifest-link-"));
  try {
    await mkdir(join(dir, "packages/investigation/src"), { recursive: true });
    await writeFile(join(dir, ".env"), "never-read");
    await symlink(
      join(dir, ".env"),
      join(dir, "packages/investigation/src/prompt.ts"),
    );
    await expect(captureImplementation(dir)).rejects.toThrow("symlink");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("demo provider implementation participates in the evaluation fingerprint", async () => {
  const dir = await mkdtemp(join(tmpdir(), "manifest-demo-"));
  try {
    await mkdir(join(dir, "packages/investigation/demo"), { recursive: true });
    await writeFile(
      join(dir, "packages/investigation/demo/provider.mjs"),
      "response-v1",
    );
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd: dir, stdio: "ignore" },
      );
    git("init", "--template=");
    git("add", "packages/investigation/demo/provider.mjs");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-m",
      "fixture",
    );
    const first = await captureImplementation(dir);
    await writeFile(
      join(dir, "packages/investigation/demo/provider.mjs"),
      "response-v2",
    );
    const modified = await captureImplementation(dir);
    expect(first.sourceDirty).toBe(false);
    expect(modified.contentHash).not.toBe(first.contentHash);
    expect(modified.sourceDirty).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
