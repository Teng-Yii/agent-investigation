import { setTimeout as delay } from "node:timers/promises";
import { restoreWorkerError } from "../report/issues.js";
import {
  realProviderPatch,
  type ProviderRuntime,
} from "../provider/deepseek.js";
import { demoRuntime } from "./demo-config.js";
import {
  localPostgresEnvironment,
  providerEnvironment,
} from "../config/environment.js";
import {
  DeepSeekHarness,
  type HarnessClient,
} from "@deepseek-ai/dsh-sdk-client";
import {
  mkdir,
  mkdtemp,
  writeFile,
  readFile,
  symlink,
  rm,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import type { InvestigationInput, Report } from "../investigation/types.js";
import type { Strategy } from "../routing/policy.js";
import {
  billionConfiguration,
  pinnedBillionEnvironment,
} from "../context/billion-adapter.js";
/** SDK transport death aborts waiting; only the atomic result file confirms business completion. */
export async function waitForIsolatedResult(
  output: string,
  client: Pick<HarnessClient, "subscribe">,
  deadline: number,
  cancelled: () => boolean,
): Promise<Report> {
  const subscription = client.subscribe(() => false); // No event queue: idle is not business completion.
  const stop = new AbortController();
  const read = async (): Promise<Report | undefined> => {
    let raw: string;
    try {
      raw = await readFile(output, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const result = JSON.parse(raw);
    if (result.error) throw restoreWorkerError(result);
    if (
      !result.report ||
      typeof result.report !== "object" ||
      Array.isArray(result.report)
    )
      throw Error("Invalid isolated result");
    return result.report;
  };
  const disconnected = async (): Promise<Report> => {
    if (stop.signal.aborted) throw Error("Result wait closed");
    if (cancelled()) throw Error("Investigation cancelled");
    if (Date.now() >= deadline) throw Error("Investigation deadline reached");
    const report = await read(); // Result may have been committed just before process exit.
    if (report) return report;
    throw Error("Isolated runtime disconnected before result");
  };
  const lost = subscription.next().then(disconnected, disconnected);
  const poll = async () => {
    while (!cancelled() && Date.now() < deadline) {
      const report = await read();
      if (report) return report;
      await delay(40, undefined, { signal: stop.signal });
    }
    throw Error(
      cancelled()
        ? "Investigation cancelled"
        : "Investigation deadline reached",
    );
  };
  try {
    return await Promise.race([poll(), lost]);
  } finally {
    stop.abort();
    subscription.close();
  }
}
export class IsolatedWorker {
  private harness?: DeepSeekHarness;
  private cancelled = false;
  private binding?: { id: string; runId?: string };
  constructor(
    private readonly root: string,
    private readonly runtimeDir: string,
    private readonly database: string,
    private readonly provider: ProviderRuntime = demoRuntime,
  ) {}
  async run(input: InvestigationInput, strategy: Strategy): Promise<Report> {
    this.binding = { id: input.id, runId: input.runId };
    if (input.contextMode !== "billion")
      throw Error("Isolated worker requires explicit billion mode");
    await mkdir(join(this.runtimeDir, "workers"), { recursive: true });
    const dir = await mkdtemp(join(this.runtimeDir, "workers", "run-")),
      home = join(this.runtimeDir, "dsh-home"),
      plugins = join(home, "profiles/sdk-minimal/node_modules");
    await mkdir(plugins, { recursive: true });
    try {
      await symlink(
        resolve(this.root, "node_modules/billion-context"),
        join(plugins, "billion-context"),
      );
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const inputFile = join(dir, "input.json"),
      output = join(dir, "output.json"),
      patch = join(dir, "worker.patch.yml"),
      config = join(dir, "bili.json");
    await writeFile(inputFile, JSON.stringify({ input, strategy }), {
      mode: 0o600,
    });
    await writeFile(
      config,
      JSON.stringify(
        billionConfiguration(
          this.provider.contextExperiment?.windowTokens ??
            Object.values(this.provider.prices.models)[0].maxInputTokens,
          this.provider.contextExperiment?.thresholdPercent ?? 75,
        ),
      ),
    );
    await writeFile(
      patch,
      `${this.provider.mode === "real" ? realProviderPatch() : "- id: llm-deepseek\n  disabled: true\n"}- insert:
    - id: typert
      name: '@deepseek-ai/dsh-typert-registry'
    - id: commands
      name: '@deepseek-ai/dsh-commands'
${
  this.provider.mode === "demo"
    ? `    - id: local-demo-provider
      name: ${JSON.stringify(resolve(this.root, "packages/investigation/demo/provider.mjs"))}
`
    : ""
}    - id: readiness
      name: ${JSON.stringify(resolve(this.root, "packages/investigation/dist/plugin.js"))}
      config:
        contextMode: billion
    - id: investigation-worker
      name: ${JSON.stringify(resolve(this.root, "packages/investigation/dist/runtime/worker-plugin.js"))}
`,
    );
    const harness = new DeepSeekHarness({
      profile: "sdk-minimal",
      dshHome: home,
      processCwd: dir,
      patches: [
        resolve(this.root, "profiles/investigation.patch.yml"),
        resolve(this.root, "node_modules/billion-context/dsh.bundle.patch.yml"),
        resolve(this.root, "profiles/context-billion.patch.yml"),
        patch,
      ],
      env: {
        ...providerEnvironment(process.env, this.provider.mode),
        ...localPostgresEnvironment(),
        ...(this.provider.mode === "real"
          ? {
              INVESTIGATION_PROVIDER_MODE: "real",
              INVESTIGATION_PROVIDER_CONFIG: JSON.stringify(
                this.provider,
                (_, v) => (typeof v === "bigint" ? v.toString() : v),
              ),
            }
          : {}),
        PATH: process.env.PATH,
        HOME: dir,
        XDG_CONFIG_HOME: join(dir, "config"),
        XDG_CACHE_HOME: join(dir, "cache"),
        XDG_STATE_HOME: join(dir, "state"),
        BILI_SESSIONS_DIR: join(this.runtimeDir, "billion-sessions"),
        BILI_CONFIG_FILE: config,
        ...pinnedBillionEnvironment,
        INVESTIGATION_TEAM_MODE: process.env.INVESTIGATION_TEAM_MODE ?? "0",
        INVESTIGATION_DB_NAME: this.database,
        INVESTIGATION_DB_PORT: process.env.INVESTIGATION_DB_PORT ?? "55439",
        INVESTIGATION_WORKER_INPUT: inputFile,
        INVESTIGATION_WORKER_OUTPUT: output,
      },
    });
    this.harness = harness;
    try {
      if (this.cancelled) throw Error("Investigation cancelled");
      await harness.start();
      const deadline = Math.min(
        input.deadlineAt ?? Date.now() + 300000,
        Date.now() + 300000,
      );
      return await waitForIsolatedResult(
        output,
        harness.client,
        deadline,
        () => this.cancelled,
      );
    } finally {
      await harness.close();
      this.harness = undefined;
      try {
        const raw = (
            await readFile(
              join(dir, "state/billion-context/proxy-origin"),
              "utf8",
            )
          ).trim(),
          origin = raw.startsWith("{") ? JSON.parse(raw).origin : raw,
          u = new URL(origin);
        if (u.hostname === "127.0.0.1")
          await fetch(origin + "/__bili/shutdown", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              connection: "close",
            },
            body: "{}",
            signal: AbortSignal.timeout(2000),
          });
      } catch {
        /* No proxy may have been created for local adapter. */
      }
      await rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      }).catch(() => {});
    }
  }
  async cancelInvestigation(id: string, runId?: string) {
    if (
      !this.binding ||
      this.binding.id !== id ||
      (runId !== undefined && this.binding.runId !== runId)
    )
      return;
    this.cancelled = true;
    await this.harness?.close();
  }
}
