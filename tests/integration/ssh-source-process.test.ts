import { afterAll, beforeAll, expect, test } from "vitest";
import { readFile, writeFile, stat, rm } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { build } from "esbuild";
import { sourceEnvironment } from "../../packages/investigation/src/sources/config";
import { join } from "node:path";
import {
  localSshFixture,
  sshEnvironmentProbe,
} from "../support/ssh-source-fixture";
import { runSshPython } from "../../packages/investigation/src/sources/ssh";
import type { CollectionContext } from "../../packages/investigation/src/sources/types";
let fixture: Awaited<ReturnType<typeof localSshFixture>>;
const context = (
  signal = new AbortController().signal,
  timeoutMs = 5000,
): CollectionContext => ({
  signal,
  resolveSecret: () => "",
  limits: {
    timeoutMs,
    maxBytes: 1000,
    maxRows: 10,
    maxFiles: 1,
    maxScanBytes: 1000,
  },
});
beforeAll(async () => {
  fixture = await localSshFixture();
});
afterAll(async () => {
  await fixture?.close();
});
test("cancelling SSH reaps the client and terminates its remote helper", async () => {
  const controller = new AbortController();
  const path = join(fixture.dir, "helper-pid");
  const operation = runSshPython(
    fixture.ssh,
    "import os,json,sys,time; p=json.load(sys.stdin); open(p['path'],'w').write(str(os.getpid())); time.sleep(30)",
    { path },
    context(controller.signal),
  );
  const cancelled = expect(operation).rejects.toMatchObject({
    code: "CANCELLED",
  });
  let pid = 0;
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      const value = await readFile(path, "utf8").catch(() => "");
      if (value) {
        pid = Number(value);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(pid).toBeGreaterThan(0);
    controller.abort();
    await cancelled;
    let alive = true;
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(alive).toBe(false);
  } finally {
    if (pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already exited */
      }
    }
  }
});
test("SSH deadline is enforced without exposing backend errors", async () => {
  await expect(
    runSshPython(
      fixture.ssh,
      "import time; time.sleep(5)",
      {},
      context(undefined, 50),
    ),
  ).rejects.toMatchObject({
    code: "LIMIT",
    message: "Source collection timed out",
  });
});
test("UTF-8 output remains intact across SSH stdout chunks", async () => {
  const result = await runSshPython(
    fixture.ssh,
    "import os,time; os.write(1,b'\\xe7'); time.sleep(0.05); os.write(1,b'\\x95'); time.sleep(0.05); os.write(1,b'\\x8c')",
    {},
    context(),
  );
  expect(result).toBe("界");
});

test("launcher source environment preserves authentication through an isolated SSH agent", async () => {
  const exec = promisify(execFile);
  const socket = join(fixture.dir, "agent.sock");
  const agent = spawn("/usr/bin/ssh-agent", ["-D", "-a", socket], {
    stdio: "ignore",
    env: { PATH: "/usr/bin:/bin", HOME: fixture.dir },
  });
  const agentClosed = new Promise<void>((resolve) =>
    agent.once("close", () => resolve()),
  );
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await stat(socket).catch(() => undefined))?.isSocket()) {
        ready = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(ready).toBe(true);
    await exec("/usr/bin/ssh-add", [join(fixture.dir, "client")], {
      env: { PATH: "/usr/bin:/bin", HOME: fixture.dir, SSH_AUTH_SOCK: socket },
    });
    const configFile = join(fixture.dir, "agent-config");
    await writeFile(
      configFile,
      (await readFile(fixture.ssh.configFile, "utf8"))
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("IdentityFile "))
        .join("\n"),
    );
    // Exercise real OpenSSH while preventing any access to the host user's
    // default private-key files. This shim adds no authentication material.
    const { bin, observation } = await sshEnvironmentProbe(fixture.dir, true);
    // Establish that this temporary agent is usable before exercising the
    // launcher's allowlisted environment propagation.
    await exec(
      "/usr/bin/ssh",
      [
        "-F",
        configFile,
        "-o",
        "IdentityFile=none",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        fixture.ssh.alias,
        "true",
      ],
      {
        env: {
          PATH: "/usr/bin:/bin",
          HOME: fixture.dir,
          SSH_AUTH_SOCK: socket,
        },
      },
    );
    const currentPath = join(fixture.dir, "agent.log");
    await writeFile(currentPath, "2026-11-17T00:00:00Z agent fixture\n");
    const modulePath = join(fixture.dir, "logs-adapter.mjs");
    await build({
      entryPoints: ["packages/investigation/src/sources/ssh-logs.ts"],
      outfile: modulePath,
      bundle: true,
      platform: "node",
      format: "esm",
      logLevel: "silent",
    });
    const sourceConfig = {
      kind: "ssh-logs",
      ssh: { alias: fixture.ssh.alias, configFile },
      currentPath,
      archivePatterns: [],
      timezone: "UTC",
    };
    const childEnv = {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: fixture.dir,
      ...sourceEnvironment({ SSH_AUTH_SOCK: socket }),
      DEEPSEEK_API_KEY: "fixture-model-key",
      INVESTIGATION_SOURCE_SECRET_OTHER: "fixture-unrelated-source-key",
    };
    const result = await exec(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import { pathToFileURL } from 'node:url';
      const { sshLogsAdapter } = await import(pathToFileURL(process.argv[1]).href);
      try {
        const result = await sshLogsAdapter.check(JSON.parse(process.argv[2]), {
          signal: new AbortController().signal,
          limits: ${JSON.stringify(context().limits)},
          resolveSecret() { throw new Error('No secret expected'); }
        });
        console.log(JSON.stringify(result));
      } catch (error) { console.log(JSON.stringify({ready:false,code:error.code})); }
    `,
        modulePath,
        JSON.stringify(sourceConfig),
      ],
      { env: childEnv, timeout: 7000 },
    );
    expect(JSON.parse(result.stdout)).toMatchObject({
      ready: true,
      capabilities: ["logs"],
    });
    expect((await readFile(observation, "utf8")).trim()).toBe(
      "absent absent absent",
    );
  } finally {
    agent.kill("SIGTERM");
    await agentClosed;
    await rm(socket, { force: true });
  }
});
