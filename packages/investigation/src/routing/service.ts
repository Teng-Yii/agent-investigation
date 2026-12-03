import { transaction } from "../db/transaction.js";
import { remainingCalls } from "../budget/call-capacity.js";
import type { Pool } from "pg";
import { BudgetLedger } from "../budget/ledger.js";
import type { InvestigationInput, Report } from "../investigation/types.js";
import type { ModelSelection } from "../runtime/port.js";
import { decide, type Decision, type Strategy } from "./policy.js";
import type { ModelCapability } from "./model-capabilities.js";
const json = (v: unknown) =>
  JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));
export class RoutingService {
  constructor(
    private readonly pool: Pool,
    private readonly capabilities: ModelCapability[],
    private readonly strategy: Strategy = "dynamic",
    mode: "test" | "real" | "installed" = "test",
  ) {
    if (
      mode === "real" &&
      capabilities.some((c) => c.qualified && c.qualification !== "verified")
    )
      throw Error("Real routing requires verified capabilities");
    if (
      mode === "installed" &&
      (capabilities.length !== 1 ||
        capabilities[0].qualification !== "installed")
    )
      throw Error("Installed investigations require one pinned route");
  }
  async trace(investigationId: string): Promise<unknown> {
    const decisions = (
      await this.pool.query(
        "SELECT seq,task_key,scope_revision,strategy,decision,signals,created_at FROM routing_decisions WHERE investigation_id=$1 ORDER BY seq",
        [investigationId],
      )
    ).rows;
    const calls = (
      await this.pool.query(
        "SELECT id,status,maximum_units,actual_units,quote,usage FROM budget_attempts WHERE account_id=$1 ORDER BY created_at",
        [investigationId],
      )
    ).rows;
    return { decisions, calls };
  }
  choose(input: InvestigationInput, missing: string[] = []): Promise<Decision> {
    return this.record(
      input,
      [...missing, ...(input.priorReports ?? []).flatMap((r) => r.missing)],
      undefined,
      (input.priorReports ?? []).flatMap((r) => r.conflicts),
    );
  }
  repair(
    input: InvestigationInput,
    current: ModelSelection,
  ): Promise<Decision> {
    return this.record(input, [], current, [], "structure");
  }
  review(
    input: InvestigationInput,
    report: Report,
    current: ModelSelection,
  ): Promise<Decision> {
    return this.record(input, report.missing, current, report.conflicts, null);
  }
  repairPresentation(
    input: InvestigationInput,
    current: ModelSelection,
  ): Promise<Decision> {
    return this.record(input, [], current, [], "presentation");
  }
  private async record(
    input: InvestigationInput,
    missing: string[],
    current?: ModelSelection,
    conflicts: string[] = [],
    failureKind: null | "structure" | "presentation" = null,
  ): Promise<Decision> {
    const balance = await new BudgetLedger(this.pool).balanceForInvestigation(
      input.id,
    );
    return transaction(this.pool, async (db) => {
      const row = (
        await db.query("SELECT * FROM investigations WHERE id=$1 FOR UPDATE", [
          input.id,
        ])
      ).rows[0];
      if (
        !row ||
        row.status !== "running" ||
        row.scope.revision !== input.scope.revision ||
        (input.runId && input.runId !== row.run_id)
      )
        throw Error("Stale routing owner");
      const key = input.taskId ?? `root:${input.scope.revision}`;
      const prior = (
        await db.query(
          "SELECT decision FROM routing_decisions WHERE investigation_id=$1 AND task_key=$2 AND scope_revision=$3",
          [input.id, key, input.scope.revision],
        )
      ).rows.map((r) => r.decision);
      const callsLeft = await remainingCalls(db as unknown as Pool, input.id);
      const deadline =
        row.deadline_at?.getTime() ?? Date.now() + row.time_budget_ms;
      const crossSource =
        !input.role &&
        input.materials.some((m) => m.kind === "code") &&
        input.materials.some((m) => m.kind !== "code");
      const signals = {
        crossSource,
        role: input.role,
        missingCount: missing.length,
        conflictCount: conflicts.length,
        inputBytes: Buffer.byteLength(JSON.stringify(input)),
        available: balance.available.units.toString(),
        unknown: balance.unknown.units.toString(),
        blockedByUnknown: balance.blockedByUnknown,
        remainingCalls: callsLeft,
        deadline,
      };
      const decision = decide({
        task: {
          crossSource,
          role: input.role,
          reviewEnabled: input.reviewEnabled,
        },
        coverage: { missing },
        conflicts,
        failureKind: balance.blockedByUnknown ? "unknown" : failureKind,
        balance: balance.available,
        remainingCalls: callsLeft,
        deadline,
        now: Date.now(),
        capabilities: this.capabilities,
        priorDecisions: prior,
        currentSelection:
          current ??
          (input.role === "coordinator"
            ? this.capabilities
                .filter((c) => c.qualified)
                .sort((a, b) => a.qualityTier - b.qualityTier)[0]?.selection
            : undefined),
        strategy: this.strategy,
      });
      await db.query(
        "INSERT INTO routing_decisions(investigation_id,task_key,scope_revision,run_id,strategy,decision,signals) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb)",
        [
          input.id,
          key,
          input.scope.revision,
          row.run_id,
          this.strategy,
          json(decision),
          json(signals),
        ],
      );
      return decision;
    });
  }
}
