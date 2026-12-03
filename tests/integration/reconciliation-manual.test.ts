import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { beforeAll, beforeEach, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { BudgetLedger } from "../../packages/investigation/src/budget/ledger";
import { BudgetReconciliation } from "../../packages/investigation/src/budget/reconciliation";
const pool = new Pool({
    connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
  }),
  ledger = new BudgetLedger(pool),
  service = new BudgetReconciliation(pool);
beforeAll(async () => {
  await applyAllMigrations(pool);
});
beforeEach(async () => {
  await pool.query("TRUNCATE materials,budget_accounts CASCADE");
  await pool.query(
    "INSERT INTO budget_accounts(id,currency,unit_scale,limit_units) VALUES('x','CNY',6,1000)",
  );
  await ledger.reserve({
    scope: { investigationId: "x" },
    attemptId: "lost",
    maximum: { currency: "CNY", units: 100n },
    kind: "investigation",
  });
  await ledger.claimDispatch("lost");
  await ledger.markUnknown("lost");
});
afterAll(() => pool.end());
test("proposed reconciliation does not release unknown fees; explicit apply is idempotent", async () => {
  const p = await service.propose("x", {
    attemptId: "lost",
    actualUnits: "30",
    currency: "CNY",
    actor: "fixture reviewer",
    evidenceRef: "synthetic-receipt-1",
    reason: "test-only manual attestation",
  });
  expect((await ledger.balance({ investigationId: "x" })).unknown.units).toBe(
    100n,
  );
  await expect(service.apply("x", p.id, false)).rejects.toThrow();
  await service.apply("x", p.id, true);
  await service.apply("x", p.id, true);
  expect((await ledger.balance({ investigationId: "x" })).settled.units).toBe(
    30n,
  );
  expect((await service.list("x"))[0].status).toBe("applied");
});
test("manual amount exceeding reserved maximum freezes rather than hides overrun", async () => {
  const p = await service.propose("x", {
    attemptId: "lost",
    actualUnits: "130",
    currency: "CNY",
    actor: "fixture",
    evidenceRef: "synthetic receipt",
    reason: "overrun test",
  });
  await service.apply("x", p.id, true);
  expect(
    (await pool.query("SELECT frozen FROM budget_accounts WHERE id='x'"))
      .rows[0].frozen,
  ).toBe(true);
});
