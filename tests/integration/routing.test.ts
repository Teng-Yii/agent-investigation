import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { beforeAll, beforeEach, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { RoutingService } from "../../packages/investigation/src/routing/service";
import { InvestigationService } from "../../packages/investigation/src/investigation/service";
import { MaterialStore } from "../../packages/investigation/src/materials/store";
const pool = new Pool({
    connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
  }),
  materials = new MaterialStore(pool);
const scope = {
  project: "fixture",
  environment: "test",
  version: "v42",
  timeStart: "2026-11-11T00:00:00Z",
  timeEnd: "2026-11-11T01:00:00Z",
  revision: 1,
};
let id: string;
const caps = [
  {
    id: "small",
    selection: { provider: "fixture", model: "small" },
    qualityTier: 1,
    qualified: true,
    maximumPerCall: { currency: "CNY", units: 100n },
  },
  {
    id: "strong",
    selection: { provider: "fixture", model: "strong" },
    qualityTier: 2,
    qualified: true,
    maximumPerCall: { currency: "CNY", units: 300n },
  },
];
beforeAll(async () => {
  await applyAllMigrations(pool);
});
beforeEach(async () => {
  await pool.query("TRUNCATE materials,budget_accounts CASCADE");
  id = await new InvestigationService(pool, materials, async () => {
    throw Error("unused");
  }).createInvestigation(scope, [], { currency: "CNY", units: 10000n });
  await pool.query("UPDATE investigations SET status='running' WHERE id=$1", [
    id,
  ]);
});
afterAll(() => pool.end());
const input = () => ({
  id,
  scope,
  materials: [],
  question: "password=not-in-routing-trace",
});
test("concurrent repair decisions consume a single durable upgrade slot", async () => {
  const service = new RoutingService(pool, caps, "dynamic");
  const ds = await Promise.all([
    service.repair(input(), caps[0].selection),
    service.repair(input(), caps[0].selection),
  ]);
  expect(ds.map((d) => d.action).sort()).toEqual(["stop", "upgrade"]);
  const rows = (await pool.query("SELECT * FROM routing_decisions")).rows;
  expect(rows).toHaveLength(2);
  expect(JSON.stringify(rows)).not.toContain("not-in-routing-trace");
});
test("real mode rejects unverified model capabilities", () => {
  expect(() => new RoutingService(pool, caps, "dynamic", "real")).toThrow(
    "verified",
  );
});
test("evidence and deadline guard routing before dispatch", async () => {
  const service = new RoutingService(pool, caps, "dynamic");
  expect((await service.choose(input(), ["logs"])).action).toBe("clarify");
  await pool.query(
    "UPDATE investigations SET deadline_at=now()-interval '1 second' WHERE id=$1",
    [id],
  );
  expect((await service.choose(input())).reasonCode).toBe("deadline");
});
test("a replaced run cannot overwrite the new owner within the same scope revision", async () => {
  const item = await materials.save("app.log", "timeout", scope);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((r) => (entered = r)),
    waiting = new Promise<void>((r) => (release = r));
  const report = (text: string) => ({
    facts: [{ text, evidence: [item.ref] }],
    hypotheses: [],
    conflicts: [],
    missing: [],
    nextChecks: [],
  });
  const oldService = new InvestigationService(pool, materials, async () => {
    entered();
    await waiting;
    return report("old");
  });
  const runId = await oldService.createInvestigation(scope, [item.id], {
    currency: "CNY",
    units: 10000n,
  });
  const old = oldService.run(runId);
  await started;
  await pool.query("UPDATE investigations SET status='queued' WHERE id=$1", [
    runId,
  ]);
  const fresh = new InvestigationService(pool, materials, async () =>
    report("fresh"),
  );
  await fresh.run(runId);
  release();
  await old;
  expect((await fresh.get(runId)).report.facts[0].text).toBe("fresh");
  expect(
    (
      await pool.query(
        "SELECT * FROM investigation_report_history WHERE investigation_id=$1",
        [runId],
      )
    ).rowCount,
  ).toBe(2);
});
test("new material invalidates same-role reuse while unchanged code is reusable", async () => {
  const { TaskBoard } = await import(
    "../../packages/investigation/src/tasks/board"
  );
  const { CooperativeRunner } = await import(
    "../../packages/investigation/src/tasks/coordinator"
  );
  const board = new TaskBoard(pool);
  const code = await materials.save(
      "change.diff",
      "static change",
      scope,
      "code",
    ),
    log = await materials.save("app.log", "timeout", scope),
    extra = await materials.save("extra.log", "new cause", scope);
  let calls = 0;
  const roles: string[] = [];
  const runner = new CooperativeRunner(pool, board, async (i) => {
    calls++;
    roles.push(i.role!);
    return {
      facts: i.materials.map((m) => ({ text: m.name, evidence: [m.ref] })),
      hypotheses: [],
      conflicts: [],
      missing: [],
      nextChecks: [],
    };
  });
  const entries = [
    { ...code, name: "change.diff", kind: "code" as const, preview: "" },
    { ...log, name: "app.log", kind: "log" as const, preview: "" },
  ];
  await runner.run({ id, scope, materials: entries });
  await board.reviseScope(id, { ...scope, revision: 2 });
  await runner.run({
    id,
    scope: { ...scope, revision: 2 },
    materials: [
      ...entries,
      { ...extra, name: "extra.log", kind: "log", preview: "" },
    ],
  });
  expect(calls).toBe(5);
  expect(roles.filter((r) => r === "code")).toHaveLength(1);
  expect(roles.filter((r) => r === "log")).toHaveLength(2);
  expect(roles.filter((r) => r === "coordinator")).toHaveLength(2);
});
test("report gaps and conflicts reach persisted routing decisions", async () => {
  const service = new RoutingService(pool, caps, "dynamic");
  const empty = {
    facts: [],
    hypotheses: [],
    conflicts: [],
    missing: [],
    nextChecks: [],
  };
  expect(
    (
      await service.review(
        input(),
        { ...empty, missing: ["Missing actual plan"] },
        caps[0].selection,
      )
    ).action,
  ).toBe("clarify");
  expect(
    (
      await service.review(
        input(),
        { ...empty, conflicts: ["Two sources disagree"] },
        caps[0].selection,
      )
    ).action,
  ).toBe("upgrade");
  const trace: any = await service.trace(id);
  expect(trace.decisions.at(-1).signals.conflictCount).toBe(1);
  expect(JSON.stringify(trace.decisions)).not.toContain("Two sources disagree");
});
test("clarification during conflict checking preserves successful worker evidence", async () => {
  const { TaskBoard } = await import(
    "../../packages/investigation/src/tasks/board"
  );
  const { CooperativeRunner } = await import(
    "../../packages/investigation/src/tasks/coordinator"
  );
  const code = await materials.save("a.diff", "code", scope, "code"),
    log = await materials.save("a.log", "log", scope);
  const runner = new CooperativeRunner(pool, new TaskBoard(pool), async (i) =>
    i.role === "coordinator"
      ? {
          facts: [],
          hypotheses: [],
          conflicts: [],
          missing: ["need more evidence"],
          nextChecks: [],
        }
      : {
          facts: [{ text: i.role!, evidence: [i.materials[0].ref] }],
          hypotheses: [],
          conflicts: i.role === "code" ? ["conflicting observations"] : [],
          missing: [],
          nextChecks: [],
        },
  );
  const r = await runner.run({
    id,
    scope,
    materials: [
      { ...code, name: "a.diff", kind: "code", preview: "" },
      { ...log, name: "a.log", kind: "log", preview: "" },
    ],
  });
  expect(r.facts).toHaveLength(2);
  expect(r.missing).toContain("need more evidence");
});
