import type { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { BudgetLedger } from "./ledger.js";
import { redact } from "../materials/store.js";
export class BudgetReconciliation {
  constructor(private readonly pool: Pool) {}
  async propose(
    accountId: string,
    data: {
      attemptId: string;
      actualUnits: string;
      currency: string;
      actor: string;
      evidenceRef: string;
      reason: string;
    },
  ) {
    if (
      !/^\d{1,18}$/.test(data.actualUnits) ||
      !data.actor?.trim() ||
      !data.evidenceRef?.trim() ||
      !data.reason?.trim() ||
      data.actor.length > 100 ||
      data.evidenceRef.length > 300 ||
      data.reason.length > 1000
    )
      throw Error("Explicit amount, reviewer and evidence reference required");
    const a = (
      await this.pool.query(
        "SELECT a.status,b.currency FROM budget_attempts a JOIN budget_accounts b ON b.id=a.account_id WHERE a.id=$1 AND a.account_id=$2",
        [data.attemptId, accountId],
      )
    ).rows[0];
    if (!a || a.status !== "unknown" || data.currency !== a.currency)
      throw Error(
        "Only unknown charge in matching account/currency can be reconciled",
      );
    const id = randomUUID();
    await this.pool.query(
      "INSERT INTO budget_reconciliations(id,attempt_id,account_id,actual_units,currency,actor,evidence_ref,reason) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
      [
        id,
        data.attemptId,
        accountId,
        data.actualUnits,
        data.currency,
        redact(data.actor),
        redact(data.evidenceRef),
        redact(data.reason),
      ],
    );
    return { id, status: "proposed" };
  }
  async apply(accountId: string, id: string, confirmed: boolean) {
    if (confirmed !== true)
      throw Error("Explicit confirmation of evidence-backed amount required");
    const r = (
      await this.pool.query(
        "SELECT * FROM budget_reconciliations WHERE id=$1 AND account_id=$2",
        [id, accountId],
      )
    ).rows[0];
    if (!r) throw Error("Unknown reconciliation");
    if (r.status === "applied") return { id, status: "applied" };
    await new BudgetLedger(this.pool).settle(
      r.attempt_id,
      { currency: r.currency, units: BigInt(r.actual_units) },
      {
        reconciliationId: id,
        source: "manual-attestation",
        evidenceRef: r.evidence_ref,
      },
    );
    await this.pool.query(
      "UPDATE budget_reconciliations SET status='applied',applied_at=now() WHERE id=$1",
      [id],
    );
    return { id, status: "applied" };
  }
  async list(accountId: string) {
    return (
      await this.pool.query(
        "SELECT id,attempt_id,actual_units,currency,actor,evidence_ref,reason,status,created_at FROM budget_reconciliations WHERE account_id=$1 ORDER BY created_at",
        [accountId],
      )
    ).rows;
  }
}
