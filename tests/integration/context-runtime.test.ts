import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { test, expect } from "vitest";
import { Pool } from "pg";
import {
  mkdtemp,
  mkdir,
  symlink,
  writeFile,
  readFile,
  rm,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createConnection } from "node:net";
import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client";
import { startContextHttp } from "../support/context-http";
test.each([false, true])(
  "real billion-context folds and restores with large block=%s",
  async (large) => {
    const pool = new Pool({
      connectionString:
        "postgres://postgres@127.0.0.1:55439/investigation_test",
    });
    await applyAllMigrations(pool);
    await pool.query("TRUNCATE materials,budget_accounts CASCADE");
    await pool.query(
      "INSERT INTO budget_accounts(id,currency,unit_scale,limit_units,closing_units) VALUES('context-fixture','CNY',6,10000000,100000)",
    );
    const dir = await mkdtemp(join(tmpdir(), "investigation-context-"));
    const fake = await startContextHttp(large);
    const plugins = join(dir, "home/profiles/sdk-minimal/node_modules");
    await mkdir(plugins, { recursive: true });
    await symlink(
      resolve("node_modules/billion-context"),
      join(plugins, "billion-context"),
    );
    const config = join(dir, "bili.json");
    await writeFile(
      config,
      JSON.stringify({
        autoUpdate: false,
        compress: {
          modelContextLimit: 32000,
          maxContextLimit: "25%",
          emergencyThresholdPercent: "95%",
          preserveRecentMessages: 3,
          preserveRecentTokens: 5000,
          externalSummary: { enabled: false },
        },
      }),
    );
    const patch = join(dir, "fixture.patch.yml");
    await writeFile(
      patch,
      `- id: llm-deepseek
  disabled: false
  config:
    apiKeyEnv: INVESTIGATION_FAKE_KEY
    baseURL: ${JSON.stringify(fake.url)}
    retryPolicy:
      mode: normal
      maxRetries: 0
- insert:
    - id: typert
      name: '@deepseek-ai/dsh-typert-registry'
    - id: commands
      name: '@deepseek-ai/dsh-commands'
    - id: readiness
      name: ${JSON.stringify(resolve("packages/investigation/dist/plugin.js"))}
      config:
        contextMode: billion
    - id: pressure-fixture
      name: ${JSON.stringify(resolve("tests/support/context-runtime-plugin.ts"))}
`,
    );
    const options = {
      profile: "sdk-minimal",
      dshHome: join(dir, "home"),
      processCwd: dir,
      patches: [
        resolve("profiles/investigation.patch.yml"),
        resolve("node_modules/billion-context/dsh.bundle.patch.yml"),
        patch,
      ],
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
      maxTokens: 2048,
      env: {
        PATH: process.env.PATH,
        INVESTIGATION_LARGE_RESTORE: large ? "1" : "0",
        HOME: dir,
        XDG_STATE_HOME: join(dir, "state"),
        XDG_CONFIG_HOME: join(dir, "config"),
        BILI_SESSIONS_DIR: join(dir, "bili-sessions"),
        BILI_CONFIG_FILE: config,
        BILI_ZONE_PORT: String(Number(new URL(fake.url).port) + 1),
        BILI_REPLAY_RETRY_MAX: "1",
        ACP_AUTO_UPDATE: "0",
        BILI_ADVISORY_CHECK: "0",
        BILI_SQLITE_AUTO_DOWNLOAD: "0",
        INVESTIGATION_FAKE_KEY: "fixture-only-not-a-real-key",
      },
      initializeTimeoutMs: 10000,
      requestTimeoutMs: 20000,
    };
    const harness = new DeepSeekHarness(options);
    let second: DeepSeekHarness | undefined;
    let primaryFailure = false;
    const originFile = join(dir, "state", "billion-context", "proxy-origin");
    async function ownedOrigin() {
      const raw = (await readFile(originFile, "utf8")).trim();
      const origin = raw.startsWith("{") ? JSON.parse(raw).origin : raw;
      const u = new URL(origin);
      if (u.hostname !== "127.0.0.1")
        throw new Error("Unexpected fixture proxy origin");
      return origin as string;
    }
    async function stopOwned(origin: string) {
      const stopped = await fetch(origin + "/__bili/shutdown", {
        method: "POST",
        headers: { "content-type": "application/json", connection: "close" },
        body: "{}",
        signal: AbortSignal.timeout(1500),
      });
      if (!stopped.ok)
        throw new Error("Fixture shutdown HTTP " + stopped.status);
      const url = new URL(origin),
        deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const open = await new Promise<boolean>((resolve) => {
          const socket = createConnection({
            host: "127.0.0.1",
            port: Number(url.port),
          });
          const finish = (value: boolean) => {
            socket.destroy();
            resolve(value);
          };
          socket.setTimeout(250, () => finish(true));
          socket.once("connect", () => finish(true));
          socket.once("error", () => finish(false));
        });
        if (!open) return;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error("Owned proxy did not stop");
    }

    try {
      const result = await harness.run(
        "Read five numbered fixture logs, inspect compression status, fold consumed history and restore exact details while preserving the pinned goal.",
      );
      await writeFile(
        ".research/context-wire-probe.json",
        JSON.stringify(
          { result: fake.result(), requests: fake.requests },
          null,
          2,
        ),
      );
      expect(
        result.finalResponse,
        JSON.stringify((harness.client as any).stderrTail),
      ).toBe("CONTEXT_FIXTURE_DONE");
      expect(fake.result().compressed).toBe(true);
      expect(fake.result().restored).toBe(true);
      expect(
        JSON.stringify(fake.requests[large ? 4 : 6].body.messages),
      ).toContain("FIXTURE_DETAIL_0");
      expect(
        JSON.stringify(fake.requests[large ? 5 : 7].body.messages),
      ).not.toContain("FIXTURE_DETAIL_0");
      const origin = await ownedOrigin();
      await harness.close();
      await stopOwned(origin);
      second = new DeepSeekHarness(options);
      const resumed = await second.resumeSession(result.sessionId);
      const resumedResult = await resumed.run(
        "Restore the earlier block again after restart, then finish.",
      );
      await writeFile(
        ".research/context-resume-probe.json",
        JSON.stringify({
          resumedResult,
          result: fake.result(),
          requests: fake.requests,
        }),
      );
      expect(resumedResult.finalResponse).toBe("CONTEXT_FIXTURE_DONE");
      expect(fake.requests).toHaveLength(12);
      expect(fake.result().extraPages).toBe(large ? 2 : 0);
      expect(fake.result().verifiedLargeRestores).toBe(large ? 2 : 0);
      expect(fake.result().restored).toBe(true);
      for (const request of fake.requests) {
        const pending = new Set<string>();
        for (const m of request.body.messages) {
          for (const b of Array.isArray(m.content) ? m.content : []) {
            if (b.type === "tool_use") pending.add(b.id);
            if (b.type === "tool_result") {
              expect(pending.has(b.tool_use_id)).toBe(true);
              pending.delete(b.tool_use_id);
            }
          }
        }
        expect(pending.size).toBe(0);
      }

      expect(
        fake.requests.every((r) =>
          JSON.stringify(r.body.system).includes("PINNED_GOAL"),
        ),
      ).toBe(true);
      const charges = (
        await pool.query(
          "SELECT sum(actual_units)::text AS spent,count(*)::int AS calls FROM budget_attempts WHERE status='settled'",
        )
      ).rows[0];
      expect(charges.calls).toBe(fake.requests.length);
      expect(BigInt(charges.spent)).toBe(
        BigInt(
          fake.requests.reduce(
            (sum, r) => sum + r.usage.input_tokens + r.usage.output_tokens * 2,
            0,
          ),
        ),
      );
    } catch (error) {
      primaryFailure = true;
      console.error("fixture primary failure", String(error));
      throw error;
    } finally {
      const origin = await ownedOrigin().catch(() => undefined);
      await harness.close();
      await second?.close();
      let cleanupError: unknown;
      if (origin)
        try {
          await stopOwned(origin);
        } catch (error) {
          cleanupError = error;
          console.error("fixture cleanup failure", String(error));
        }
      await fake.close();
      await pool.end();
      if (!cleanupError) await rm(dir, { recursive: true, force: true });
      // eslint-disable-next-line no-unsafe-finally -- surface cleanup failure only when the test itself passed
      else if (!primaryFailure) throw cleanupError;
    }
  },
  30000,
);
