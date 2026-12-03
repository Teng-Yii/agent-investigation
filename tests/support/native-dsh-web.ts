import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";

/** Start the shipped Web client with a fresh profile. Its one-use browser link stays in memory. */
export async function withNativeDsh(
  workbenchPort: number,
  visit: (entryUrl: string) => Promise<void>,
) {
  const scratch = await mkdtemp(join(tmpdir(), "investigation-dsh-web-"));
  const patch = join(scratch, "test.patch.yml");
  await writeFile(
    patch,
    JSON.stringify([
      { id: "investigation-workbench-client", config: { workbenchPort } },
    ]),
  );
  const child = spawn(
    process.execPath,
    [
      resolve("node_modules/@deepseek-ai/dsh/lib/bin.js"),
      "web",
      "--patch",
      resolve("dist/dsh-workbench.patch.yml"),
      "--patch",
      patch,
      "--no-open",
      "--port",
      "0",
    ],
    {
      cwd: scratch,
      env: { PATH: process.env.PATH, DSH_HOME: scratch, LANG: "en_US.UTF-8" },
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  let startupTimeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const url = await Promise.race([
      new Promise<string>((ok, fail) => {
        lines.on("line", (line: string) => {
          const match = line.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\S*)/);
          if (match) ok(match[1]);
        });
        startupTimeout = setTimeout(
          () => fail(Error("DSH Web did not announce readiness")),
          35000,
        );
      }),
      exited.then(([code]) => {
        throw Error(`DSH Web exited during startup (${code})`);
      }),
    ]);
    clearTimeout(startupTimeout);
    await visit(url);
  } finally {
    clearTimeout(startupTimeout);
    lines.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 4000);
      try {
        await exited;
      } finally {
        clearTimeout(force);
      }
    }
    await rm(scratch, { recursive: true, force: true });
  }
}
