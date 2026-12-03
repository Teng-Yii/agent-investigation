import { MaterialWithdrawal } from "../../packages/investigation/src/memory/withdrawal";
import { beforeAll, afterAll, test, expect, vi } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { TeamDirectory } from "../../packages/investigation/src/team/access";
import { IncidentService } from "../../packages/investigation/src/team/incidents";
import { TeamMaterials } from "../../packages/investigation/src/team/materials";
import { TeamBudget } from "../../packages/investigation/src/team/budget";
import { TeamInvestigations } from "../../packages/investigation/src/team/investigations";
import { TeamRoutes } from "../../packages/investigation/src/team/routes";
import { BudgetLedger } from "../../packages/investigation/src/budget/ledger";
import type { InvestigationInput } from "../../packages/investigation/src/investigation/types";
const schema = "continuation_" + randomUUID().replaceAll("-", "");
const admin = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
});
const pool = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
  options: `-c search_path=${schema},public`,
});
const directory = new TeamDirectory(pool),
  incidents = new IncidentService(pool),
  materials = new TeamMaterials(pool);
let owner: string, viewer: string, outsider: string, project: string;
const services: TeamInvestigations[] = [];
beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await applyAllMigrations(pool);
  [owner, viewer, outsider] = [randomUUID(), randomUUID(), randomUUID()];
  for (const id of [owner, viewer, outsider])
    await pool.query(
      "INSERT INTO team_users(id,username,display_name,password_hash,is_admin) VALUES($1,$2,'fixture','disabled-fixture',$3)",
      [id, id, id === owner],
    );
  project = await directory.createProject(owner, "Agent 验收");
  await directory.setMember(owner, project, viewer, "viewer");
});
afterAll(async () => {
  for (const service of services) await service.close();
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
});
async function fixture(strategy = "dynamic") {
  const incident = await incidents.create(owner, project, {
    title: "合成调查",
    impact: "合成",
    service: "orders",
    environment: "test",
    version: "v42",
    severity: "P2",
    ownerId: owner,
    occurredAt: "2026-11-13T01:00:00Z",
  });
  const upload = (content: string) =>
    materials.upload(owner, incident, {
      name: "evidence.log",
      content,
      kind: "log",
      source: "synthetic",
      timeEnd: "2026-11-13T02:00:00Z",
    });
  const first = await upload("请求超时，等待分段计时");
  const period = randomUUID();
  const parent = await new TeamBudget(pool).createPeriod(
    owner,
    period,
    "1000000",
    100,
  );
  const inputs: InvestigationInput[] = [],
    strategies: string[] = [];
  const runner = {
    cancel: async () => {},
    run: async (input: InvestigationInput, chosen: string) => {
      inputs.push(input);
      strategies.push(chosen);
      const ledger = new BudgetLedger(pool),
        attemptId = randomUUID();
      await ledger.reserve({
        scope: { investigationId: input.id, experimentId: parent },
        attemptId,
        kind: "investigation",
        maximum: { currency: "CNY", units: 10n },
      });
      await ledger.claimDispatch(attemptId);
      await ledger.settle(attemptId, { currency: "CNY", units: 10n });
      const m = input.materials.at(-1)!;
      return {
        facts: [
          {
            text: "材料记录了请求现象",
            evidence: [{ ...m.ref, startLine: 1, endLine: 1 }],
          },
        ],
        hypotheses: [],
        conflicts: [],
        missing: input.notes?.length ? [] : ["请补充计时记录"],
        nextChecks: ["核对分段计时"],
      };
    },
  };
  const service = new TeamInvestigations(pool, runner);
  services.push(service);
  const request = {
    requestKey: randomUUID(),
    question: "调查超时",
    materialIds: [first.id],
    budgetUnits: "10000",
    strategy,
    contextMode: "native",
    period,
  };
  const run = await service.create(owner, incident, request);
  const row = async () =>
    (await pool.query("SELECT * FROM investigations WHERE id=$1", [run]))
      .rows[0];
  const finish = async () =>
    vi.waitFor(async () =>
      expect(["partial", "completed"]).toContain((await row()).status),
    );
  await service.start(owner, incident, run);
  await finish();
  return {
    service,
    incident,
    run,
    parent,
    first,
    inputs,
    strategies,
    upload,
    row,
    finish,
    request,
    runner,
  };
}
test("team default starts a single Agent without fixed code/log tasks", async () => {
  const f = await fixture("dynamic-single");
  expect(f.strategies).toEqual(["dynamic-single"]);
  const routes = new TeamRoutes(pool, f.runner);
  const { strategy: _strategy, ...request } = {
    ...f.request,
    requestKey: randomUUID(),
  };
  const result = (await routes.handle(
    owner,
    `incidents/${f.incident}/investigations`,
    "POST",
    request,
    new URLSearchParams(),
  )) as { id: string };
  await vi.waitFor(async () =>
    expect(
      (
        await pool.query("SELECT status FROM investigations WHERE id=$1", [
          result.id,
        ])
      ).rows[0].status,
    ).toBe("partial"),
  );
  expect(
    (
      await pool.query(
        "SELECT strategy FROM workbench_settings WHERE investigation_id=$1",
        [result.id],
      )
    ).rows[0].strategy,
  ).toBe("dynamic-single");
  await routes.investigations.close();
});
test("continuation preserves history and cumulative charges, changes run, renews only execution time, and deduplicates retries", async () => {
  const f = await fixture(),
    old = await f.row(),
    extra = await f.upload("分段计时：连接等待 100ms");
  await pool.query(
    "UPDATE investigations SET deadline_at=now()-interval '1 hour' WHERE id=$1",
    [f.run],
  );
  const request = {
    requestKey: randomUUID(),
    revision: old.scope.revision,
    text: "核对新计时记录",
    materialIds: [extra.id],
    timeBudgetMs: 60000,
  };
  await Promise.all([
    f.service.resume(owner, f.incident, f.run, request),
    f.service.resume(owner, f.incident, f.run, request),
  ]);
  await f.finish();
  const row = await f.row(),
    result = await f.service.get(owner, f.incident, f.run);
  expect(row.run_id).not.toBe(old.run_id);
  expect(row.scope.revision).toBeGreaterThan(old.scope.revision);
  expect(row.material_ids.sort()).toEqual([f.first.id, extra.id].sort());
  expect(row.deadline_at.getTime()).toBeGreaterThan(Date.now());
  expect(row.deadline_at.getTime()).toBeLessThan(Date.now() + 61000);
  expect(f.inputs).toHaveLength(2);
  expect(f.inputs[1].notes?.map((n) => n.text)).toEqual(["核对新计时记录"]);
  expect(result.cost.settled).toBe("20");
  expect(result.history).toHaveLength(2);
  expect(result.history[0].report.missing).toEqual(["请补充计时记录"]);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM budget_attempts WHERE account_id=$1 AND dispatched_at IS NOT NULL",
        [f.run],
      )
    ).rows[0].n,
  ).toBe(2);
  await expect(
    f.service.resume(owner, f.incident, f.run, {
      ...request,
      text: "不同请求",
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(
    f.service.resume(owner, f.incident, f.run, {
      ...request,
      requestKey: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});
test("continuation rejects unauthorized actors, foreign materials and changed incident scope without mutating the run", async () => {
  const f = await fixture(),
    other = await fixture(),
    old = await f.row();
  const request = {
    requestKey: randomUUID(),
    revision: old.scope.revision,
    text: "继续",
    materialIds: [],
    timeBudgetMs: 60000,
  };
  for (const actor of [viewer, outsider])
    await expect(
      f.service.resume(actor, f.incident, f.run, request),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    f.service.resume(owner, f.incident, f.run, {
      ...request,
      materialIds: [other.first.id],
    }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await pool.query("UPDATE incidents SET version='v43' WHERE id=$1", [
    f.incident,
  ]);
  await expect(
    f.service.resume(owner, f.incident, f.run, request),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect((await f.row()).scope).toEqual(old.scope);
  expect(f.inputs).toHaveLength(1);
});
test.each(["unknown", "expired", "closed", "exhausted", "revoked"])(
  "continuation refuses %s authorization without resetting the ledger",
  async (kind) => {
    const f = await fixture(),
      old = await f.row();
    if (kind === "unknown") {
      const ledger = new BudgetLedger(pool),
        attemptId = randomUUID();
      await ledger.reserve({
        scope: { investigationId: f.run, experimentId: f.parent },
        attemptId,
        kind: "investigation",
        maximum: { currency: "CNY", units: 20n },
      });
      await ledger.claimDispatch(attemptId);
      await ledger.markUnknown(attemptId);
    } else if (kind === "expired")
      await pool.query(
        "UPDATE budget_accounts SET authorization_expires_at=now()-interval '1 minute' WHERE id=$1",
        [f.parent],
      );
    else if (kind === "closed")
      await pool.query("UPDATE budget_accounts SET closed=true WHERE id=$1", [
        f.parent,
      ]);
    else if (kind === "exhausted")
      await pool.query("UPDATE budget_accounts SET max_calls=1 WHERE id=$1", [
        f.parent,
      ]);
    else
      await pool.query("UPDATE team_users SET disabled=true WHERE id=$1", [
        owner,
      ]);
    try {
      await expect(
        f.service.resume(owner, f.incident, f.run, {
          requestKey: randomUUID(),
          revision: old.scope.revision,
          text: "继续",
          materialIds: [],
          timeBudgetMs: 60000,
        }),
      ).rejects.toBeTruthy();
      expect((await f.row()).scope).toEqual(old.scope);
      expect(f.inputs).toHaveLength(1);
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM incident_activity WHERE incident_id=$1 AND kind='investigation.continued'",
            [f.incident],
          )
        ).rows[0].n,
      ).toBe(0);
    } finally {
      if (kind === "revoked")
        await pool.query("UPDATE team_users SET disabled=false WHERE id=$1", [
          owner,
        ]);
    }
  },
);
test.each(["running", "queued", "cancelled"])(
  "continuation rejects %s runs",
  async (status) => {
    const f = await fixture(),
      old = await f.row();
    await pool.query("UPDATE investigations SET status=$2 WHERE id=$1", [
      f.run,
      status,
    ]);
    await expect(
      f.service.resume(owner, f.incident, f.run, {
        requestKey: randomUUID(),
        revision: old.scope.revision,
        text: "继续",
        materialIds: [],
        timeBudgetMs: 60000,
      }),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(f.inputs).toHaveLength(1);
  },
);
test("continuation rejects empty input and unbounded execution windows", async () => {
  const f = await fixture(),
    old = await f.row();
  const request = {
    requestKey: randomUUID(),
    revision: old.scope.revision,
    text: "",
    materialIds: [],
    timeBudgetMs: 60000,
  };
  await expect(
    f.service.resume(owner, f.incident, f.run, request),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  for (const timeBudgetMs of [0, -1, 300001, 1.5])
    await expect(
      f.service.resume(owner, f.incident, f.run, {
        ...request,
        text: "继续",
        timeBudgetMs,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
});
test("audit failure rolls back continuation inputs, material membership and deadline together", async () => {
  const f = await fixture(),
    old = await f.row(),
    extra = await f.upload("new evidence");
  await pool.query(
    "CREATE FUNCTION reject_continuation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind='investigation.continued' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF; RETURN NEW; END $$",
  );
  await pool.query(
    "CREATE TRIGGER reject_continuation BEFORE INSERT ON incident_activity FOR EACH ROW EXECUTE FUNCTION reject_continuation()",
  );
  try {
    await expect(
      f.service.resume(owner, f.incident, f.run, {
        requestKey: randomUUID(),
        revision: old.scope.revision,
        text: "追加说明",
        materialIds: [extra.id],
        timeBudgetMs: 60000,
      }),
    ).rejects.toThrow("synthetic audit failure");
    const current = await f.row();
    expect(current.scope).toEqual(old.scope);
    expect(current.deadline_at).toEqual(old.deadline_at);
    expect(current.material_ids).toEqual(old.material_ids);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM investigation_notes WHERE investigation_id=$1",
          [f.run],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(f.inputs).toHaveLength(1);
  } finally {
    await pool.query("DROP TRIGGER reject_continuation ON incident_activity");
    await pool.query("DROP FUNCTION reject_continuation()");
  }
});
test("history hides reports whose selected source was withdrawn", async () => {
  const f = await fixture();
  await new MaterialWithdrawal(pool, async () => {}).withdrawMaterial(
    f.first.id,
    "synthetic withdrawal",
  );
  const result = await f.service.get(owner, f.incident, f.run);
  expect(result.report.facts).toEqual([]);
  expect(result.history).toHaveLength(1);
  expect(result.history[0].report.facts).toEqual([]);
  expect(result.history[0].sourceAvailable).toBe(false);
});
test("continuation succeeds with a single database connection", async () => {
  const f = await fixture(),
    old = await f.row();
  const single = new Pool({
    connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
    options: `-c search_path=${schema},public`,
    max: 1,
    connectionTimeoutMillis: 500,
  });
  const service = new TeamInvestigations(single, f.runner);
  try {
    await service.resume(owner, f.incident, f.run, {
      requestKey: randomUUID(),
      revision: old.scope.revision,
      text: "检查补充说明",
      materialIds: [],
      timeBudgetMs: 60000,
    });
    await f.finish();
    expect(f.inputs).toHaveLength(2);
  } finally {
    await service.close();
    await single.end();
  }
});
test("continuation passes the preceding hypothesis as unverified analysis without triggering missing-evidence routing", async () => {
  const f = await fixture(),
    old = await f.row();
  const prior = {
    ...old.report,
    hypotheses: [
      {
        text: "连接等待可能解释部分超时，尚待核对",
        evidence: [f.inputs[0].materials[0].ref],
      },
    ],
  };
  await pool.query("UPDATE investigations SET report=$2 WHERE id=$1", [
    f.run,
    prior,
  ]);
  await pool.query(
    "UPDATE investigation_report_history SET report=$2 WHERE investigation_id=$1",
    [f.run, prior],
  );
  await f.service.resume(owner, f.incident, f.run, {
    requestKey: randomUUID(),
    revision: old.scope.revision,
    text: "请核对上一轮的连接等待假设",
    materialIds: [],
    timeBudgetMs: 60000,
  });
  await f.finish();
  expect(f.inputs[1].previousReport?.report.hypotheses[0].text).toBe(
    "连接等待可能解释部分超时，尚待核对",
  );
  expect(f.inputs[1].previousReport?.report.missing).toEqual([
    "请补充计时记录",
  ]);
  expect(f.inputs[1].previousReport?.scopeRevision).toBe(old.scope.revision);
  expect(f.inputs[1].priorReports).toBeUndefined();
});
test("explicitly withdrawn historical output is neither displayed nor supplied to the next Agent", async () => {
  const f = await fixture(),
    old = await f.row();
  await pool.query(
    "UPDATE investigation_report_history SET source_withdrawn=true WHERE investigation_id=$1",
    [f.run],
  );
  expect(
    (await f.service.get(owner, f.incident, f.run)).history[0].report.facts,
  ).toEqual([]);
  await f.service.resume(owner, f.incident, f.run, {
    requestKey: randomUUID(),
    revision: old.scope.revision,
    text: "重新核对原始材料",
    materialIds: [],
    timeBudgetMs: 60000,
  });
  await f.finish();
  expect(f.inputs[1].previousReport).toBeUndefined();
});
