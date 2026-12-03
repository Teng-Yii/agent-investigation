import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeEach, expect, test } from "vitest";
import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { BudgetLedger } from "../../packages/investigation/src/budget/ledger.js";
import { remainingCalls } from "../../packages/investigation/src/budget/call-capacity.js";
import type {
  ManagedCatalog,
  ManagedRoute,
} from "../../packages/investigation/src/provider/catalog.js";
import {
  InstalledModels,
  installationAccount,
  syncInstallationBudgets,
} from "../../packages/investigation/src/provider/installed.js";
import { TeamDirectory } from "../../packages/investigation/src/team/access.js";
import { IncidentService } from "../../packages/investigation/src/team/incidents.js";
import { TeamInvestigations } from "../../packages/investigation/src/team/investigations.js";
import { PersonalRoutes } from "../../packages/investigation/src/personal/routes.js";

const database = "postgres://postgres@127.0.0.1:55439/investigation_test";
let schema: string, pool: Pool;
const admin = new Pool({ connectionString: database });

const actor = randomUUID();
let project: string, incident: string;
const base: ManagedRoute = {
  id: "rmb",
  vendor: "custom",
  label: "人民币线路",
  protocol: "anthropic-messages",
  model: "training",
  currency: "CNY",
  baseUrl: "http://127.0.0.1:43101",
  credentialEnv: "SYNTHETIC_API_KEY",
  priceSource: "https://example.com/training",
  priceVersion: "test",
  priceCapturedAt: new Date().toISOString(),
  price: {
    maxInputTokens: 4000,
    maxOutputTokens: 2000,
    inputRate: "10000",
    cacheReadRate: "10000",
    cacheWriteRate: "10000",
    outputRate: "20000",
    reasoningIncludedInOutput: true,
  },
};
const catalog: ManagedCatalog = {
  version: 1,
  defaultRoute: "rmb",
  routes: [base, { ...base, id: "usd", label: "美元线路", currency: "USD" }],
  budgets: {
    CNY: { totalUnits: "250000", runUnits: "150000", maxCalls: 1 },
    USD: { totalUnits: "400000", runUnits: "200000", maxCalls: 10 },
  },
};
const config = (c: ManagedCatalog | null = catalog) =>
  new InstalledModels(c, { SYNTHETIC_API_KEY: "offline-test-value" });
const report = {
  facts: [],
  hypotheses: [],
  conflicts: [],
  missing: ["合成测试，不涉及模型调用"],
  nextChecks: [],
};
function team(installation: InstalledModels, visited: string[] = []) {
  return new TeamInvestigations(pool, {
    installation,
    modelMode: installation.catalog ? "real" : "manual",
    async run(_input, _strategy, binding) {
      visited.push(installation.restore(binding).route.id);
      return report;
    },
    async cancel() {},
  });
}
const request = (routeId: string) => ({
  requestKey: randomUUID(),
  question: "检查订单队列的课堂样例",
  materialIds: [],
  sourceIds: [],
  sourceBindings: [],
  contextMode: "native" as const,
  personalEntry: true,
  strategy: "dynamic-single" as const,
  routeId,
  memoryEnabled: false,
  cooperationEnabled: false,
  period: "client-supplied-period",
  budgetUnits: "999999999",
});

async function applyCatalog() {
  const db = await pool.connect();
  try {
    await syncInstallationBudgets(db, catalog);
  } finally {
    db.release();
  }
}
beforeEach(async () => {
  schema = "installed_" + randomUUID().replaceAll("-", "");
  pool = new Pool({
    connectionString: database,
    options: `-c search_path=${schema},public`,
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await applyAllMigrations(pool);
  await pool.query(
    "INSERT INTO team_users(id,username,display_name,password_hash,is_admin) VALUES($1,'installer','安装者','fixture',true)",
    [actor],
  );
  project = await new TeamDirectory(pool).createProject(actor, "课堂");
  incident = await new IncidentService(pool).create(actor, project, {
    title: "队列延迟",
    impact: "合成",
    service: "订单",
    environment: "local",
    version: "fixture",
    occurredAt: new Date().toISOString(),
    ownerId: actor,
    severity: "P3",
  });
  await applyCatalog();
});
afterEach(async () => {
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
});
afterAll(() => admin.end());

test("keeps CNY and USD roots, consumption, unknown and call count across a second installer startup", async () => {
  const service = team(config()),
    ledger = new BudgetLedger(pool);
  const yuan = await service.create(actor, incident, request("rmb")),
    dollar = await service.create(actor, incident, request("usd"));
  for (const [id, currency, limit] of [
    [yuan, "CNY", "150000"],
    [dollar, "USD", "200000"],
  ]) {
    const stored = (
      await pool.query(
        "SELECT currency,limit_units,parent_id FROM budget_accounts WHERE id=$1",
        [id],
      )
    ).rows[0];
    expect(stored).toEqual({
      currency,
      limit_units: limit,
      parent_id: installationAccount(currency),
    });
  }
  const attempt = randomUUID();
  await ledger.reserve({
    scope: { investigationId: yuan, experimentId: installationAccount("CNY") },
    attemptId: attempt,
    maximum: { currency: "CNY", units: 400n },
    kind: "investigation",
  });
  expect(await ledger.claimDispatch(attempt)).toBe(true);
  await ledger.settle(
    attempt,
    { currency: "CNY", units: 230n },
    { inputTokens: 20, outputTokens: 6 },
  );
  const unconfirmed = randomUUID();
  await ledger.reserve({
    scope: {
      investigationId: dollar,
      experimentId: installationAccount("USD"),
    },
    attemptId: unconfirmed,
    maximum: { currency: "USD", units: 550n },
    kind: "investigation",
  });
  expect(await ledger.claimDispatch(unconfirmed)).toBe(true);
  await ledger.markUnknown(unconfirmed);
  await applyCatalog();
  const cny = await ledger.balance({
      investigationId: installationAccount("CNY"),
    }),
    usd = await ledger.balance({ investigationId: installationAccount("USD") });
  expect(cny.settled).toEqual({ currency: "CNY", units: 230n });
  expect(cny.unknown.units).toBe(0n);
  expect(usd.settled.units).toBe(0n);
  expect(usd.unknown).toEqual({ currency: "USD", units: 550n });
  expect(await remainingCalls(pool, installationAccount("CNY"))).toBe(0);
  expect(await remainingCalls(pool, installationAccount("USD"))).toBe(9);
  const view = await config().workspaceView(false, pool);
  expect(view.modelCatalog.routes.map((r) => [r.available, r.reason])).toEqual([
    [false, expect.stringContaining("共享预算")],
    [false, expect.stringContaining("待核对")],
  ]);
  expect(view).not.toHaveProperty("installation");
  await service.close();
});

test("retains the selected route across default changes and reads the original report without its original credentials", async () => {
  const visited: string[] = [];
  const initial = team(config({ ...catalog, defaultRoute: "usd" }), visited);
  const input = request("usd");
  const id = await initial.create(actor, incident, input);
  expect(await initial.create(actor, incident, input)).toBe(id);
  await initial.start(actor, incident, id);
  await initial.close();
  const changedDefault = team(config(catalog), visited);
  const row = await changedDefault.get(actor, incident, id);
  expect(row).toMatchObject({
    routeId: "usd",
    routeLabel: "美元线路",
    cost: { currency: "USD" },
    scope: { revision: 1 },
    status: "partial",
  });
  const next = {
    requestKey: randomUUID(),
    revision: 1,
    text: "继续确认原来源",
    materialIds: [],
    timeBudgetMs: 5000,
  };
  await changedDefault.resume(actor, incident, id, next);
  await changedDefault.close();
  expect(visited).toEqual(["usd", "usd"]);
  const altered = team(
    config({
      ...catalog,
      routes: catalog.routes.map((r) =>
        r.id === "usd" ? { ...r, model: "changed-target" } : r,
      ),
    }),
    visited,
  );
  expect((await altered.get(actor, incident, id)).scope?.revision).toBe(2);
  await expect(
    altered.resume(actor, incident, id, {
      ...next,
      requestKey: randomUUID(),
      revision: 2,
    }),
  ).rejects.toThrow(/原模型路线已变更/);
  expect(visited).toEqual(["usd", "usd"]);
  await altered.close();
  const historical = team(config(null));
  expect(historical.enabled).toBe(false);
  expect((await historical.get(actor, incident, id)).routeId).toBe("usd");
  await expect(
    historical.create(actor, incident, request("usd")),
  ).rejects.toThrow(/未配置/);
  expect((await historical.get(actor, incident, id)).scope?.revision).toBe(2);
  await historical.close();
});

test("resolves the original idempotency key after the installer changes the per-investigation limit", async () => {
  const submit = request("usd");
  const original = team(config());
  const id = await original.create(actor, incident, submit);
  await original.close();
  const updated = team(
    config({
      ...catalog,
      budgets: {
        ...catalog.budgets,
        USD: { ...catalog.budgets.USD!, runUnits: "250000" },
      },
    }),
  );
  try {
    expect(await updated.create(actor, incident, submit)).toBe(id);
    expect(
      (
        await pool.query(
          "SELECT limit_units FROM budget_accounts WHERE id=$1",
          [id],
        )
      ).rows[0].limit_units,
    ).toBe("200000");
    await expect(
      updated.create(actor, incident, { ...submit, question: "不同的问题" }),
    ).rejects.toThrow(/幂等/);
  } finally {
    await updated.close();
  }
});

test("returns a committed personal receipt when the default or credentials disappear and never dispatches twice", async () => {
  const submit = { ...request("usd"), routeId: undefined };
  const body = { ...submit, incidentId: incident, basis: [] };
  const visited: string[] = [];
  const old = team(config({ ...catalog, defaultRoute: "usd" }), visited);
  const handler = (svc: TeamInvestigations) =>
    new PersonalRoutes(
      pool,
      svc,
      svc.enabled ? "real" : "manual",
      async () => {},
    );
  const call = (svc: TeamInvestigations, actorId = actor) =>
    handler(svc).handle(
      actorId,
      "investigations",
      "POST",
      body,
      new URLSearchParams(),
    );
  const receipt = await call(old);
  await old.close();
  const changed = team(config(catalog), visited),
    missing = team(config(null), visited);
  expect(await call(changed)).toEqual(receipt);
  expect(await call(missing)).toEqual(receipt);
  expect(visited).toEqual(["usd"]);
  const outsider = randomUUID();
  await pool.query(
    "INSERT INTO team_users(id,username,display_name,password_hash,is_admin) VALUES($1,'outside','外部测试','fixture',false)",
    [outsider],
  );
  await expect(call(missing, outsider)).rejects.toThrow();
  expect(
    (await pool.query("SELECT count(*)::int n FROM investigations")).rows[0].n,
  ).toBe(1);
  await changed.close();
  await missing.close();
});

test("recognises a pre-change managed fingerprint using its archived target and initial run cap", async () => {
  const input = request("usd"),
    old = team(config());
  const id = await old.create(actor, incident, input);
  // Format used by the original installed launcher, including the effective server policy.
  const legacy = {
    ...input,
    routeId: "usd",
    budgetUnits: "200000",
    period: installationAccount("USD"),
  };
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        ...legacy,
        question: input.question,
        materialIds: [],
        sourceIds: [],
      }),
    )
    .digest("hex");
  await pool.query(
    "UPDATE incident_investigations SET request_hash=$2 WHERE investigation_id=$1",
    [id, fingerprint],
  );
  await pool.query(
    "INSERT INTO budget_adjustments(event_id,account_id,previous_units,next_units) VALUES($1,$2,200000,240000)",
    [randomUUID(), id],
  );
  await pool.query(
    "UPDATE budget_accounts SET limit_units=240000 WHERE id=$1",
    [id],
  );
  await old.close();
  const missing = team(config(null));
  expect(await missing.submit(actor, incident, input)).toBe(id);
  expect((await missing.get(actor, incident, id)).status).toBe("queued");
  await expect(
    missing.submit(actor, incident, { ...input, question: "another question" }),
  ).rejects.toThrow(/幂等/);
  await missing.close();
});
