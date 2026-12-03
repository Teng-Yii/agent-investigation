import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { test, expect } from "vitest";
import { Pool } from "pg";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client";
import { MaterialStore } from "../../packages/investigation/src/materials/store";
import { InvestigationService } from "../../packages/investigation/src/investigation/service";
test("cold dsh restart replays completed root without another provider request", async () => {
  const pool = new Pool({
      connectionString:
        "postgres://postgres@127.0.0.1:55439/investigation_test",
    }),
    dir = await mkdtemp(join(tmpdir(), "investigation-cold-recovery-"));
  try {
    await applyAllMigrations(pool);
    await pool.query("TRUNCATE materials,budget_accounts CASCADE");
    const scope = {
        project: "fixture",
        environment: "test",
        version: "v42",
        timeStart: "2026-11-11T00:00:00Z",
        timeEnd: "2026-11-11T01:00:00Z",
        revision: 1,
      },
      store = new MaterialStore(pool),
      m = await store.save("app.log", "timeout", scope),
      service = new InvestigationService(pool, store, async () => {
        throw Error("unused");
      }),
      id = await service.createInvestigation(scope, [m.id], {
        currency: "CNY",
        units: 10000n,
      });
    const patch = join(dir, "test.patch.yml"),
      input = join(dir, "input.json"),
      output = join(dir, "result.json"),
      trace = join(dir, "calls");
    await writeFile(input, JSON.stringify({ id }));
    await writeFile(
      patch,
      "- insert:\n    - id: fake\n      name: " +
        JSON.stringify(resolve("tests/support/fake-provider.mjs")) +
        "\n    - id: investigation\n      name: " +
        JSON.stringify(resolve("tests/support/investigation-plugin.ts")) +
        "\n",
    );
    async function run(recover: boolean) {
      await rm(output, { force: true });
      const h = new DeepSeekHarness({
        profile: "sdk-minimal",
        dshHome: join(dir, "home"),
        processCwd: dir,
        patches: [resolve("profiles/investigation.patch.yml"), patch],
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          INVESTIGATION_TEST_TRACE: trace,
          INVESTIGATION_FAKE_REPORT: "1",
          INVESTIGATION_FIXTURE_INPUT: input,
          INVESTIGATION_FIXTURE_RESULT: output,
          INVESTIGATION_STARTUP_RECOVERY: recover ? "1" : "0",
        },
      });
      try {
        await h.start();
        for (let i = 0; i < 200; i++) {
          try {
            return JSON.parse(await readFile(output, "utf8"));
          } catch {}
          await new Promise((r) => setTimeout(r, 25));
        }
        throw Error("No native recovery result");
      } finally {
        await h.close();
      }
    }
    expect((await run(false)).status).toBe("completed");
    await pool.query(
      "UPDATE investigations SET status='running',report=NULL WHERE id=$1",
      [id],
    );
    expect((await run(true)).status).toBe("completed");
    expect((await readFile(trace, "utf8")).trim().split("\n")).toHaveLength(1);
    expect((await service.get(id)).cost.settled).toBe("16");
  } finally {
    await pool.end();
    await rm(dir, { recursive: true, force: true });
  }
});
