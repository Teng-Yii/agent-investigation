import { test, expect } from "vitest";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadProjectEnvironment,
  localPostgresEnvironment,
  providerEnvironment,
  configurationStatus,
} from "../../packages/investigation/src/config/environment";
async function fixture(
  files: Record<string, string>,
  check: (root: string) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "agent-env-test-"));
  try {
    for (const [name, text] of Object.entries(files))
      await writeFile(join(root, name), text);
    await check(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
test("missing optional file leaves demo usable", async () => {
  await fixture({}, async (root) => {
    const env = {};
    await loadProjectEnvironment(root, env);
    expect(configurationStatus(env)).toEqual({
      deepseekApiKeyConfigured: false,
    });
  });
});
test("loads quoted key without executing expansion or importing unrelated environment", async () => {
  await fixture(
    {
      ".env":
        'DEEPSEEK_API_KEY="fixture-key-$HOME"\nNODE_OPTIONS=--inspect\nPATH=/unexpected\n',
    },
    async (root) => {
      const env: Record<string, string> = {};
      await loadProjectEnvironment(root, env);
      expect(env).toEqual({ DEEPSEEK_API_KEY: "fixture-key-$HOME" });
    },
  );
});
test("system env overrides local file, and local file overrides base file", async () => {
  await fixture(
    {
      ".env": "DEEPSEEK_API_KEY=base-fixture",
      ".env.local": "DEEPSEEK_API_KEY=local-fixture",
    },
    async (root) => {
      const shell = { DEEPSEEK_API_KEY: "shell-fixture" };
      await loadProjectEnvironment(root, shell);
      expect(shell.DEEPSEEK_API_KEY).toBe("shell-fixture");
      const env: Record<string, string> = {};
      await loadProjectEnvironment(root, env);
      expect(env.DEEPSEEK_API_KEY).toBe("local-fixture");
    },
  );
});
test("child propagation is narrow and demo never receives a key", () => {
  const env = {
    DEEPSEEK_API_KEY: "fixture-only",
    UNRELATED_SECRET: "must-not-pass",
  };
  expect(providerEnvironment(env, "demo")).toEqual({});
  expect(providerEnvironment(env, "real")).toEqual({
    DEEPSEEK_API_KEY: "fixture-only",
  });
  expect(JSON.stringify(configurationStatus(env))).not.toContain(
    "fixture-only",
  );
});
test("real mode refuses missing key without including values in errors", () => {
  expect(() => providerEnvironment({}, "real")).toThrow("DEEPSEEK_API_KEY");
  const secret = "fixture-invalid\nsecond-line";
  try {
    providerEnvironment({ DEEPSEEK_API_KEY: secret }, "real");
    throw Error("should reject");
  } catch (e) {
    expect(String(e)).not.toContain(secret);
    expect(String(e)).toContain("Invalid");
  }
});
test("setup never overwrites an existing file; checker prints only status", async () => {
  const { spawnSync } = await import("node:child_process");
  const { resolve } = await import("node:path");
  const setup = resolve("scripts/setup-env.mjs"),
    check = resolve("scripts/check-config.mjs");
  await fixture({ ".env.example": "DEEPSEEK_API_KEY=\n" }, async (root) => {
    const opts = {
      cwd: root,
      env: { PATH: process.env.PATH },
      encoding: "utf8" as const,
    };
    const first = spawnSync(process.execPath, [setup], opts);
    expect(first.status).toBe(0);
    await writeFile(
      join(root, ".env"),
      "DEEPSEEK_API_KEY=fixture-never-print\n",
    );
    const second = spawnSync(process.execPath, [setup], opts);
    expect(second.status).toBe(0);
    expect(second.stdout).toContain("left unchanged");
    const result = spawnSync(process.execPath, [check], opts);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      configured: false,
      defaultRoute: null,
      routes: [],
      reason: "请联系安装者配置模型与预算，已有报告仍可查阅。",
    });
    expect(
      result.stdout + result.stderr + second.stdout + second.stderr,
    ).not.toContain("fixture-never-print");
  });
});
test("real local configuration files are ignored while template is publishable", async () => {
  const { spawnSync } = await import("node:child_process");
  // Source archives carry the ignore rules, without a seller checkout or its history.
  await fixture(
    { ".gitignore": await readFile(".gitignore", "utf8") },
    async (root) => {
      const git = (...args: string[]) =>
        spawnSync("git", args, { cwd: root }).status;
      expect(git("init", "-q")).toBe(0);
      for (const name of [".env", ".env.local", ".runtime/workbench.pgpass"])
        expect(git("check-ignore", "-q", name)).toBe(0);
      expect(git("check-ignore", "-q", ".env.example")).toBe(1);
    },
  );
});

test("isolated runtimes inherit the local database identity and explicit passfile only", () => {
  expect(localPostgresEnvironment({})).toEqual({});
  expect(
    localPostgresEnvironment({
      PGUSER: "learner",
      PGPASSFILE: "/private/test.pgpass",
      PGPASSWORD: "test-only",
      PGHOST: "other",
    }),
  ).toEqual({
    PGUSER: "learner",
    PGPASSFILE: "/private/test.pgpass",
  });
  expect(() => localPostgresEnvironment({ PGPASSFILE: "relative" })).toThrow(
    /absolute/,
  );
});
