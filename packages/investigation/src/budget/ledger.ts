import { isDeepStrictEqual } from "node:util";
import { transaction } from "../db/transaction.js";
import type { Pool, PoolClient } from "pg";
import type {
  ReserveInput,
  Reservation,
  BudgetScope,
  Balance,
  Money,
} from "./types.js";
type Account = {
  id: string;
  currency: string;
  unit_scale: number;
  parent_id: string | null;
  limit_units: string;
  closing_units: string;
  frozen: boolean;
  closed?: boolean;
  max_calls?: number | null;
  authorization_expires_at?: Date | null;
};
type Attempt = {
  id: string;
  account_id: string;
  kind: string;
  maximum_units: string;
  actual_units: string | null;
  status: string;
  dispatched_at: Date | null;
  quote: Record<string, unknown> | null;
  usage: Record<string, unknown> | null;
  billing_calculation?: Record<string, unknown> | null;
};
type Queryable = Pick<PoolClient, "query">;
function checkMoney(m: Money): void {
  if (typeof m.units !== "bigint" || m.units < 0n)
    throw new Error("Money must be nonnegative integer units");
}
async function account(
  db: Queryable,
  id: string,
  lock = false,
): Promise<Account> {
  const { rows } = await db.query<Account>(
    `SELECT * FROM budget_accounts WHERE id=$1${lock ? " FOR UPDATE" : ""}`,
    [id],
  );
  if (!rows[0]) throw new Error("Unknown budget account");
  return rows[0];
}
async function hierarchy(db: Queryable, id: string): Promise<Account[]> {
  const child = await account(db, id);
  const accounts: Account[] = [];
  if (child.parent_id) {
    const parent = await account(db, child.parent_id, true);
    if (parent.parent_id) throw new Error("Only two budget levels supported");
    accounts.push(parent);
  }
  const locked = await account(db, id, true);
  if (locked.parent_id !== child.parent_id)
    throw new Error("Account hierarchy changed");
  accounts.push(locked);
  return accounts;
}
async function totals(db: Queryable, a: Account): Promise<Balance> {
  const { rows } = await db.query(
    `SELECT
 COALESCE(SUM(actual_units) FILTER (WHERE status='settled'),0) AS settled,
 COALESCE(SUM(maximum_units) FILTER (WHERE status='reserved'),0) AS reserved,
 COALESCE(SUM(maximum_units) FILTER (WHERE status='unknown'),0) AS unknown
 FROM budget_attempts WHERE account_id=$1 OR account_id IN (SELECT id FROM budget_accounts WHERE parent_id=$1)`,
    [a.id],
  );
  const r = rows[0],
    money = (units: bigint): Money => ({ units, currency: a.currency });
  const settled = BigInt(r.settled),
    reserved = BigInt(r.reserved),
    unknown = BigInt(r.unknown),
    closing = BigInt(a.closing_units);
  return {
    settled: money(settled),
    reserved: money(reserved),
    unknown: money(unknown),
    closingReserve: money(closing),
    available: money(
      BigInt(a.limit_units) - settled - reserved - unknown - closing,
    ),
  };
}
export class BudgetLedger {
  constructor(private readonly pool: Pool) {}
  private transaction<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
    return transaction(this.pool, fn);
  }
  private async event(
    db: PoolClient,
    id: string,
    kind: string,
    units: bigint | null = null,
  ): Promise<void> {
    await db.query(
      "INSERT INTO budget_events(attempt_id,kind,units) VALUES($1,$2,$3)",
      [id, kind, units?.toString() ?? null],
    );
  }
  async reserve(input: ReserveInput): Promise<Reservation> {
    checkMoney(input.maximum);
    return this.transaction(async (db) => {
      const accounts = await hierarchy(db, input.scope.investigationId),
        child = accounts.at(-1)!;
      if (input.unitScale !== undefined && child.unit_scale !== input.unitScale)
        throw new Error("Budget currency scale mismatch");
      if ((input.scope.experimentId ?? null) !== child.parent_id)
        throw new Error("Budget scope does not match stored parent");
      for (const a of accounts) {
        if (
          a.currency !== input.maximum.currency ||
          a.unit_scale !== child.unit_scale
        )
          throw new Error("Budget currency or scale mismatch");
      }
      const previous = await db.query<Attempt>(
        "SELECT * FROM budget_attempts WHERE id=$1 FOR UPDATE",
        [input.attemptId],
      );
      if (previous.rows[0]) {
        const old = previous.rows[0];
        if (
          old.account_id !== child.id ||
          old.kind !== input.kind ||
          BigInt(old.maximum_units) !== input.maximum.units ||
          !isDeepStrictEqual(old.quote ?? null, input.quote ?? null)
        )
          throw new Error("conflicting attempt id reuse");
        return { id: old.id, attemptId: old.id };
      }
      for (const a of accounts) {
        if (
          a.authorization_expires_at &&
          a.authorization_expires_at.getTime() <= Date.now()
        )
          throw Error("Spending authorization expired");
        if (a.closed) throw new Error("Budget account closed");
        if (a.frozen)
          throw new Error("Budget frozen after accounting violation");
        const balance = await totals(db, a);
        if (balance.unknown.units > 0n)
          throw Error("Pending unknown charges require reconciliation");
        if (balance.available.units < input.maximum.units)
          throw new Error("Insufficient budget");
      }
      await db.query(
        "INSERT INTO budget_attempts(id,account_id,kind,maximum_units,status,quote) VALUES($1,$2,$3,$4,'reserved',$5::jsonb)",
        [
          input.attemptId,
          child.id,
          input.kind,
          input.maximum.units.toString(),
          JSON.stringify(input.quote ?? null),
        ],
      );
      await this.event(db, input.attemptId, "reserved", input.maximum.units);
      return { id: input.attemptId, attemptId: input.attemptId };
    });
  }
  async scopeForInvestigation(
    id: string,
    db: Queryable = this.pool,
  ): Promise<BudgetScope> {
    const a = await account(db, id);
    return {
      investigationId: id,
      ...(a.parent_id ? { experimentId: a.parent_id } : {}),
    };
  }
  async balanceForInvestigation(
    id: string,
    db: Queryable = this.pool,
  ): Promise<Balance & { blockedByUnknown: boolean }> {
    const scope = await this.scopeForInvestigation(id, db);
    const child = await this.balance(scope, db);
    let blockedByUnknown = child.unknown.units > 0n;
    if (scope.experimentId) {
      const parent = await this.balance(
        {
          investigationId: scope.experimentId,
        },
        db,
      );
      blockedByUnknown ||= parent.unknown.units > 0n;
      if (parent.available.units < child.available.units)
        child.available = parent.available;
    }
    return { ...child, blockedByUnknown };
  }
  async balance(
    scope: BudgetScope,
    db: Queryable = this.pool,
  ): Promise<Balance> {
    const a = await account(db, scope.investigationId);
    if ((scope.experimentId ?? null) !== a.parent_id)
      throw new Error("Budget scope does not match stored parent");
    return totals(db, a);
  }
  private async mutate(
    id: string,
    fn: (db: PoolClient, row: Attempt, accounts: Account[]) => Promise<void>,
  ): Promise<void> {
    await this.transaction(async (db) => {
      const lookup = await db.query<Attempt>(
        "SELECT * FROM budget_attempts WHERE id=$1",
        [id],
      );
      if (!lookup.rows[0]) throw new Error("Unknown attempt");
      // Always acquire the same parent -> child -> attempt order as reserve.
      const accounts = await hierarchy(db, lookup.rows[0].account_id);
      const { rows } = await db.query<Attempt>(
        "SELECT * FROM budget_attempts WHERE id=$1 FOR UPDATE",
        [id],
      );
      await fn(db, rows[0], accounts);
    });
  }
  async settle(
    id: string,
    actual: Money,
    usage?: Record<string, unknown>,
    calculation?: Record<string, unknown>,
  ): Promise<void> {
    checkMoney(actual);
    await this.mutate(id, async (db, row, accounts) => {
      if (accounts.some((a) => a.currency !== actual.currency))
        throw new Error("Budget currency mismatch");
      if (row.status === "settled") {
        if (
          BigInt(row.actual_units!) !== actual.units ||
          (usage !== undefined && !isDeepStrictEqual(row.usage, usage)) ||
          (calculation !== undefined &&
            !isDeepStrictEqual(row.billing_calculation, calculation))
        )
          throw new Error("conflicting settlement");
        return;
      }
      if (row.status === "released")
        throw new Error("Cannot settle released unsent attempt");
      await db.query(
        "UPDATE budget_attempts SET status='settled',actual_units=$2,usage=$3::jsonb,billing_calculation=$4::jsonb WHERE id=$1",
        [
          id,
          actual.units.toString(),
          JSON.stringify(usage ?? null),
          JSON.stringify(calculation ?? null),
        ],
      );
      await this.event(db, id, "settled", actual.units);
      if (actual.units > BigInt(row.maximum_units)) {
        await db.query(
          "UPDATE budget_accounts SET frozen=true WHERE id=ANY($1::text[])",
          [accounts.map((a) => a.id)],
        );
        await this.event(
          db,
          id,
          "over-reservation",
          actual.units - BigInt(row.maximum_units),
        );
      }
    });
  }
  async markUnknown(
    id: string,
    authoritativeUsage?: Record<string, unknown>,
  ): Promise<void> {
    await this.mutate(id, async (db, row) => {
      if (row.status === "unknown" || row.status === "settled") return;
      if (row.status !== "reserved")
        throw new Error("Cannot mark released attempt unknown");
      await db.query(
        "UPDATE budget_attempts SET status='unknown',usage=COALESCE($2::jsonb,usage),billing_calculation=CASE WHEN $2::jsonb IS NULL THEN billing_calculation ELSE jsonb_build_object('basis','unavailable') END WHERE id=$1",
        [id, authoritativeUsage ? JSON.stringify(authoritativeUsage) : null],
      );
      await this.event(db, id, "unknown", BigInt(row.maximum_units));
    });
  }
  async releaseUnsent(id: string): Promise<void> {
    await this.mutate(id, async (db, row) => {
      if (row.status === "released") return;
      if (row.status === "unknown")
        throw new Error("Cannot release unknown charge");
      if (row.status !== "reserved" || row.dispatched_at)
        throw new Error("Cannot release sent or settled attempt");
      await db.query(
        "UPDATE budget_attempts SET status='released' WHERE id=$1",
        [id],
      );
      await this.event(db, id, "released", BigInt(row.maximum_units));
    });
  }
  async claimDispatch(id: string, maxCalls?: number): Promise<boolean> {
    let claimed = false;
    await this.mutate(id, async (db, row, accounts) => {
      if (row.dispatched_at || row.status !== "reserved") return;
      for (const a of accounts) {
        if (
          a.authorization_expires_at &&
          a.authorization_expires_at.getTime() <= Date.now()
        )
          throw Error("Spending authorization expired");
        if (a.closed) throw new Error("Budget account closed");
        if (a.frozen) throw new Error("Budget frozen");
      }
      for (const a of accounts) {
        if (a.max_calls) {
          const n = Number(
            (
              await db.query(
                "SELECT count(*) AS n FROM budget_attempts WHERE dispatched_at IS NOT NULL AND (account_id=$1 OR account_id IN(SELECT id FROM budget_accounts WHERE parent_id=$1))",
                [a.id],
              )
            ).rows[0].n,
          );
          if (n >= a.max_calls)
            throw Error("Authorized session call limit reached");
        }
      }
      const child = accounts.at(-1)!;
      for (const a of accounts)
        if ((await totals(db, a)).unknown.units > 0n)
          throw Error("Pending unknown charges require reconciliation");
      const count = await db.query(
        "SELECT count(*)::integer AS n FROM budget_attempts WHERE account_id=$1 AND dispatched_at IS NOT NULL",
        [child.id],
      );
      if (count.rows[0].n >= (maxCalls ?? child.max_calls ?? 12))
        throw new Error("Model call limit reached");
      const validUntil = row.quote?.priceExpiresAt;
      if (
        validUntil !== undefined &&
        (typeof validUntil !== "string" ||
          !(Date.parse(validUntil) > Date.now()))
      )
        throw Error("Model price expired before dispatch");
      await db.query(
        "UPDATE budget_attempts SET dispatched_at=clock_timestamp() WHERE id=$1",
        [id],
      );
      await this.event(db, id, "dispatched");
      claimed = true;
    });
    return claimed;
  }
  async closeAccount(id: string): Promise<void> {
    await this.transaction(async (db) => {
      await hierarchy(db, id);
      await db.query("UPDATE budget_accounts SET closed=true WHERE id=$1", [
        id,
      ]);
    });
  }
}
