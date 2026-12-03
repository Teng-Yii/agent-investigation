import type { Pool } from "pg";
import { administrator } from "./access.js";
import { transaction } from "./db.js";
import { text, TeamError } from "./errors.js";
export class TeamBudget {
  constructor(private pool: Pool) {}
  async createPeriod(
    actor: string,
    period: string,
    limit: string,
    maxCalls: number,
  ) {
    await administrator(this.pool, actor);
    period = text(period, "预算周期", 80);
    if (
      !/^[a-zA-Z0-9_-]+$/.test(period) ||
      !/^\d{1,15}$/.test(limit) ||
      BigInt(limit) <= 0n ||
      !Number.isSafeInteger(maxCalls) ||
      maxCalls < 1 ||
      maxCalls > 100000
    )
      throw new TeamError("INVALID_INPUT", "周期、额度或请求上限不合法");
    return transaction(this.pool, async (db) => {
      await administrator(db, actor);
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        "team-budget:" + period,
      ]);
      if (
        (
          await db.query("SELECT 1 FROM team_budget_periods WHERE period=$1", [
            period,
          ])
        ).rowCount
      )
        throw new TeamError(
          "CONFLICT",
          "该周期已存在，重启或重复创建不会重置额度",
        );
      const account = "team-" + period;
      await db.query(
        "INSERT INTO budget_accounts(id,currency,unit_scale,limit_units,max_calls) VALUES($1,'CNY',6,$2,$3)",
        [account, limit, maxCalls],
      );
      await db.query(
        "INSERT INTO team_budget_periods(period,account_id,created_by) VALUES($1,$2,$3)",
        [period, account, actor],
      );
      return account;
    });
  }
  async get(actor: string) {
    await administrator(this.pool, actor);
    return (
      await this.pool.query(
        "SELECT p.period,b.id,b.limit_units,b.max_calls,b.frozen,b.closed FROM team_budget_periods p JOIN budget_accounts b ON b.id=p.account_id ORDER BY p.created_at DESC",
      )
    ).rows;
  }
}
