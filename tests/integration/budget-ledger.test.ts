import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { beforeAll, beforeEach, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { BudgetLedger } from "../../packages/investigation/src/budget/ledger";
const pool = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
  max: 8,
});
const ledger = new BudgetLedger(pool);
const money = (units: bigint, currency = "CNY") => ({ units, currency });
const scope = { investigationId: "child", experimentId: "parent" };
async function account(
  id: string,
  limit: number,
  parent: string | null = null,
  reserve = 0,
) {
  await pool.query(
    "INSERT INTO budget_accounts(id,currency,unit_scale,limit_units,closing_units,parent_id) VALUES($1,$2,6,$3,$4,$5)",
    [id, "CNY", limit, reserve, parent],
  );
}
beforeAll(async () => {
  const db = await pool.query("select current_database() as name");
  expect(db.rows[0].name).toBe("investigation_test");
  await applyAllMigrations(pool);
});
beforeEach(async () => {
  await pool.query("TRUNCATE budget_attempts,budget_accounts CASCADE");
  await account("parent", 1000);
  await account("child", 1000, "parent", 100);
});
afterAll(async () => {
  await pool.end();
});
test("concurrent reservations cannot spend the same remaining balance", async () => {
  const results = await Promise.allSettled(
    ["a", "b"].map((attemptId) =>
      ledger.reserve({
        scope,
        attemptId,
        maximum: money(600n),
        kind: "investigation",
      }),
    ),
  );
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect((await ledger.balance(scope)).available.units).toBe(300n);
});
test("parent budget bounds concurrent child and judge accounts", async () => {
  await account("judge", 1000, "parent");
  const results = await Promise.allSettled([
    ledger.reserve({
      scope,
      attemptId: "a",
      maximum: money(600n),
      kind: "investigation",
    }),
    ledger.reserve({
      scope: { investigationId: "judge", experimentId: "parent" },
      attemptId: "b",
      maximum: money(600n),
      kind: "judge",
    }),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(
    (await ledger.balance({ investigationId: "parent" })).available.units,
  ).toBe(400n);
});
test("settlement releases only the difference and is idempotent", async () => {
  await ledger.reserve({
    scope,
    attemptId: "a",
    maximum: money(600n),
    kind: "investigation",
  });
  await ledger.settle("a", money(200n));
  await ledger.settle("a", money(200n));
  const b = await ledger.balance(scope);
  expect(b.settled.units).toBe(200n);
  expect(b.reserved.units).toBe(0n);
  expect(b.available.units).toBe(700n);
  expect(
    (await ledger.balance({ investigationId: "parent" })).settled.units,
  ).toBe(200n);
  await expect(ledger.settle("a", money(300n))).rejects.toThrow("conflicting");
});
test("unknown charges survive a new ledger instance and cannot be released", async () => {
  await ledger.reserve({
    scope,
    attemptId: "a",
    maximum: money(600n),
    kind: "compression",
  });
  await ledger.markUnknown("a");
  const restarted = new BudgetLedger(pool);
  expect((await restarted.balance(scope)).unknown.units).toBe(600n);
  await expect(restarted.releaseUnsent("a")).rejects.toThrow("unknown");
  expect((await restarted.balance(scope)).available.units).toBe(300n);
});
test("unsent release restores both parent and child capacity", async () => {
  await ledger.reserve({
    scope,
    attemptId: "a",
    maximum: money(600n),
    kind: "memory",
  });
  await ledger.releaseUnsent("a");
  await ledger.releaseUnsent("a");
  expect((await ledger.balance(scope)).available.units).toBe(900n);
  expect(
    (await ledger.balance({ investigationId: "parent" })).available.units,
  ).toBe(1000n);
});
test("wrong currency, scope and negative money are rejected before reservation", async () => {
  await expect(
    ledger.reserve({
      scope,
      attemptId: "a",
      maximum: money(1n, "USD"),
      kind: "investigation",
    }),
  ).rejects.toThrow("currency");
  await expect(
    ledger.reserve({
      scope: { investigationId: "child" },
      attemptId: "b",
      maximum: money(1n),
      kind: "investigation",
    }),
  ).rejects.toThrow("scope");
  await expect(
    ledger.reserve({
      scope,
      attemptId: "c",
      maximum: money(-1n),
      kind: "investigation",
    }),
  ).rejects.toThrow("nonnegative");
  expect((await ledger.balance(scope)).available.units).toBe(900n);
});
test("overshoot records real cost and freezes parent and child", async () => {
  await ledger.reserve({
    scope,
    attemptId: "a",
    maximum: money(600n),
    kind: "investigation",
  });
  await ledger.settle("a", money(1100n));
  expect((await ledger.balance(scope)).settled.units).toBe(1100n);
  await expect(
    ledger.reserve({
      scope,
      attemptId: "b",
      maximum: money(1n),
      kind: "investigation",
    }),
  ).rejects.toThrow("frozen");
  await account("other", 1000, "parent");
  await expect(
    ledger.reserve({
      scope: { investigationId: "other", experimentId: "parent" },
      attemptId: "c",
      maximum: money(1n),
      kind: "investigation",
    }),
  ).rejects.toThrow("frozen");
});
test("attempt id reuse cannot silently change amount or ownership", async () => {
  await ledger.reserve({
    scope,
    attemptId: "a",
    maximum: money(600n),
    kind: "investigation",
  });
  await ledger.reserve({
    scope,
    attemptId: "a",
    maximum: money(600n),
    kind: "investigation",
  });
  await expect(
    ledger.reserve({
      scope,
      attemptId: "a",
      maximum: money(601n),
      kind: "investigation",
    }),
  ).rejects.toThrow("conflicting");
  expect((await ledger.balance(scope)).reserved.units).toBe(600n);
});
test("shared unknown blocks sibling reservations and pre-reserved dispatch until reconciled", async () => {
  await account("sibling", 1000, "parent");
  const sibling = { investigationId: "sibling", experimentId: "parent" };
  await ledger.reserve({
    scope,
    attemptId: "unknown-a",
    maximum: money(100n),
    kind: "investigation",
  });
  await ledger.reserve({
    scope: sibling,
    attemptId: "queued-b",
    maximum: money(100n),
    kind: "investigation",
  });
  await ledger.claimDispatch("unknown-a");
  await ledger.markUnknown("unknown-a");
  expect(
    (await ledger.balanceForInvestigation("sibling")).blockedByUnknown,
  ).toBe(true);
  expect((await ledger.balanceForInvestigation("sibling")).unknown.units).toBe(
    0n,
  );
  await expect(ledger.claimDispatch("queued-b")).rejects.toThrow(/unknown/i);
  await expect(
    ledger.reserve({
      scope: sibling,
      attemptId: "new-b",
      maximum: money(100n),
      kind: "investigation",
    }),
  ).rejects.toThrow(/unknown/i);
  expect(
    (
      await pool.query(
        "select dispatched_at from budget_attempts where id='queued-b'",
      )
    ).rows[0].dispatched_at,
  ).toBeNull();
  await ledger.settle("unknown-a", money(60n));
  expect(await ledger.claimDispatch("queued-b")).toBe(true);
  expect((await ledger.balanceForInvestigation("sibling")).unknown.units).toBe(
    0n,
  );
});
