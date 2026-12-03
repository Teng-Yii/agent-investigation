import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { priceSnapshotFixture } from "../support/deepseek-price-snapshot";
import { test, expect } from "vitest";
import { Pool } from "pg";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  symlink,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client";
import { buildRealConfig } from "../../packages/investigation/src/provider/deepseek";
import { InvestigationService } from "../../packages/investigation/src/investigation/service";
import { MaterialStore } from "../../packages/investigation/src/materials/store";
import { startDeepSeekMessagesFixture } from "../support/deepseek-messages-http";
const serialize = (x: unknown) =>
  JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : v));
test.each(["native", "billion", "interrupted", "billion-repair"] as const)(
  "official Messages adapter offline contract: %s",
  async (mode) => {
    const pool = new Pool({
        connectionString:
          "postgres://postgres@127.0.0.1:55439/investigation_test",
      }),
      dir = await mkdtemp(join(tmpdir(), "deepseek-offline-")),
      server = await startDeepSeekMessagesFixture(
        mode === "interrupted",
        mode === "billion-repair",
      );
    const context = mode.startsWith("billion") ? "billion" : "native";
    let harness: DeepSeekHarness | undefined;
    try {
      await applyAllMigrations(pool);
      await pool.query("TRUNCATE materials,budget_accounts CASCADE");
      const config = buildRealConfig(
        {
          data: [
            {
              id: "deepseek-flash",
              context_window: 1048576,
              max_output_tokens: 393216,
              input_modalities: ["text"],
            },
          ],
        },
        { totalUnits: "10000000", maxCalls: 3, model: "deepseek-flash" },
        priceSnapshotFixture(),
      );
      config.authorization = {
        totalUnits: "10000000",
        maxCalls: 3,
        model: "deepseek-flash",
        accountId: "offline-auth",
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      };
      await pool.query(
        "INSERT INTO budget_accounts(id,currency,unit_scale,limit_units,max_calls,authorization_expires_at) VALUES('offline-auth','CNY',6,10000000,3,now()+interval '1 minute')",
      );
      const home = join(dir, "home"),
        plugins = join(home, "profiles/sdk-minimal/node_modules");
      await mkdir(plugins, { recursive: true });
      if (context === "billion")
        await symlink(
          resolve("node_modules/billion-context"),
          join(plugins, "billion-context"),
        );
      const patch = join(dir, "test.patch.yml"),
        output = join(dir, "output.json"),
        inputPath = join(dir, "input.json"),
        ready = join(dir, "ready"),
        bili = join(dir, "bili.json");
      await writeFile(
        bili,
        JSON.stringify({
          autoUpdate: false,
          compress: {
            modelContextLimit: 1048576,
            externalSummary: { enabled: false },
          },
        }),
      );
      await writeFile(
        patch,
        `- id: llm-deepseek
  disabled: false
  config:
    baseURL: ${JSON.stringify(server.url)}
    apiKeyEnv: DEEPSEEK_API_KEY
    thinking: disabled
    reasoningEffort: off
    maxTokens: 2048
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
        contextMode: ${context}
    - id: test-product
      name: ${JSON.stringify(resolve("packages/investigation/dist/" + (context === "native" ? "web/plugin.js" : "runtime/worker-plugin.js")))}
`,
      );
      const scope = {
        project: "offline",
        environment: "test",
        version: "v1",
        timeStart: "2026-11-12T00:00:00Z",
        timeEnd: "2026-11-12T01:00:00Z",
        revision: 1,
      };
      let id: string | undefined;
      if (context === "billion") {
        const store = new MaterialStore(pool),
          m = await store.save("fixture.log", "synthetic timeout", scope),
          service = new InvestigationService(pool, store, async () => {
            throw Error("unused");
          });
        id = await service.createInvestigation(
          scope,
          [m.id],
          { currency: "CNY", units: BigInt(config.defaultRunUnits) },
          "fixture",
          { experimentId: "offline-auth" },
        );
        const runId = randomUUID();
        await pool.query(
          "UPDATE investigations SET status='running',run_id=$2 WHERE id=$1",
          [id, runId],
        );
        await writeFile(
          inputPath,
          serialize({
            input: {
              id,
              runId,
              contextMode: "billion",
              scope,
              question: "fixture",
              materials: [
                { ...m, name: "fixture.log", kind: "log", preview: "" },
              ],
              deadlineAt: Date.now() + 30000,
            },
            strategy: "dynamic",
          }),
        );
      }
      harness = new DeepSeekHarness({
        profile: "sdk-minimal",
        dshHome: home,
        processCwd: dir,
        patches: [
          resolve("profiles/investigation.patch.yml"),
          ...(context === "billion"
            ? [
                resolve("node_modules/billion-context/dsh.bundle.patch.yml"),
                resolve("profiles/context-billion.patch.yml"),
              ]
            : [resolve("profiles/context-native.patch.yml")]),
          patch,
        ],
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          XDG_STATE_HOME: join(dir, "state"),
          XDG_CONFIG_HOME: join(dir, "config"),
          XDG_CACHE_HOME: join(dir, "cache"),
          DEEPSEEK_API_KEY: "fixture-only-no-real-secret",
          INVESTIGATION_PROVIDER_MODE: "real",
          INVESTIGATION_PROVIDER_CONFIG: serialize(config),
          INVESTIGATION_DB_NAME: "investigation_test",
          INVESTIGATION_DB_PORT: "55439",
          INVESTIGATION_PORT: "4324",
          INVESTIGATION_ROOT: process.cwd(),
          INVESTIGATION_RUNTIME_DIR: dir,
          INVESTIGATION_READY_FILE: ready,
          INVESTIGATION_WORKER_INPUT: inputPath,
          INVESTIGATION_WORKER_OUTPUT: output,
          BILI_CONFIG_FILE: bili,
          BILI_SESSIONS_DIR: join(dir, "sessions"),
          ACP_AUTO_UPDATE: "0",
          BILI_ADVISORY_CHECK: "0",
          BILI_SQLITE_AUTO_DOWNLOAD: "0",
          BILI_REPLAY_RETRY_MAX: "1",
          BILI_NATIVE_ATTACH_EXTERNAL: "0",
        },
      });
      await harness.start();
      if (context === "native") {
        for (let i = 0; i < 100; i++) {
          try {
            await readFile(ready);
            break;
          } catch {}
          await new Promise((r) => setTimeout(r, 30));
        }
        const boot = await fetch("http://127.0.0.1:4324/api/bootstrap"),
          settings = (await boot.json()) as any,
          headers = {
            "content-type": "application/json",
            Origin: "http://127.0.0.1:4324",
            Cookie: boot.headers.get("set-cookie")!.split(";")[0],
            "x-csrf-token": settings.csrf,
          };
        expect(settings.mode).toBe("real");
        const created = await fetch(
          "http://127.0.0.1:4324/api/investigations",
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              scope,
              question: "fixture",
              files: [
                {
                  name: "fixture.log",
                  content: "synthetic timeout",
                  kind: "log",
                },
              ],
              budget: config.defaultRunUnits,
              strategy: "dynamic",
              scenario: "normal",
              contextMode: "native",
            }),
          },
        );
        id = ((await created.json()) as any).id;
        expect(id).toBeTruthy();
        let terminalResult: any;
        for (let i = 0; i < 150; i++) {
          const r = await fetch(
            "http://127.0.0.1:4324/api/investigations/" + id,
            { headers },
          );
          const result: any = await r.json();
          if (!["queued", "running"].includes(result.status)) {
            terminalResult = result;
            break;
          }
          await new Promise((r) => setTimeout(r, 30));
        }
        expect(
          terminalResult,
          "A terminal investigation state must be observed",
        ).toBeDefined();
        if (mode === "interrupted") {
          expect(terminalResult.status).toBe("paused_budget");
          expect(terminalResult.cost.settled).toBe("0");
          expect(terminalResult.cost.unknown).toBe("5242880");
          expect(server.requests).toHaveLength(1);
          return;
        }
        expect(terminalResult.status, JSON.stringify(terminalResult)).toBe(
          "completed",
        );
        expect(terminalResult.cost.settled).toBe("90");
        const denied = await fetch(
          "http://127.0.0.1:4324/api/investigations/" + id + "/reconcile",
          { method: "POST", headers, body: "{}" },
        );
        expect(denied.status).toBe(400);
        const exported = await (
          await fetch(
            "http://127.0.0.1:4324/api/investigations/" + id + "/report",
            { headers },
          )
        ).text();
        expect(exported).toContain("费用上界");
        expect(exported).not.toContain("fixture-only-no-real-secret");
      } else {
        let result: any;
        for (let i = 0; i < 150; i++) {
          try {
            result = JSON.parse(await readFile(output, "utf8"));
            break;
          } catch {}
          await new Promise((r) => setTimeout(r, 30));
        }
        expect(result?.report?.facts, JSON.stringify(result)).toHaveLength(1);
      }
      expect(server.requests).toHaveLength(mode === "billion-repair" ? 3 : 2);
      expect(
        server.requests.every(
          (r) =>
            r.model === "deepseek-flash" &&
            r.hadFixtureCredential &&
            // Real report output is min(4096, model ceiling); see docs/release/pilot-results.md.
            r.maxTokens === 4096,
        ),
      ).toBe(true);
      expect(server.requests[0].tools).toContain("material_read");
      const fees = (
        await pool.query(
          "SELECT actual_units,maximum_units,usage FROM budget_attempts WHERE account_id=$1 ORDER BY created_at",
          [id],
        )
      ).rows;
      expect(fees.map((f) => f.actual_units)).toEqual(
        mode === "billion-repair" ? ["45", "45", "45"] : ["45", "45"],
      );
      expect(fees.every((f) => f.maximum_units === "5242880")).toBe(true);
    } finally {
      await harness?.close();
      try {
        const raw = (
            await readFile(
              join(dir, "state/billion-context/proxy-origin"),
              "utf8",
            )
          ).trim(),
          origin = raw.startsWith("{") ? JSON.parse(raw).origin : raw;
        if (new URL(origin).hostname === "127.0.0.1")
          await fetch(origin + "/__bili/shutdown", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              connection: "close",
            },
            body: "{}",
            signal: AbortSignal.timeout(2000),
          });
      } catch {}
      await server.close();
      await pool.end();
      await rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  },
);
