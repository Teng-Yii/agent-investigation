import type { Pool } from "pg";
import type { TaskBoard } from "./board.js";
import type { TaskRow, Artifact } from "./types.js";
import { BudgetLedger } from "../budget/ledger.js";
export type RecoveryOutcome =
  | { state: "completed"; artifact: Artifact }
  | { state: "unknown" };
export interface ReconcileResult {
  replayed: string[];
  pendingUnknown: string[];
  invalidated: string[];
}
export class Reconciler {
  constructor(
    private readonly pool: Pool,
    private readonly board: TaskBoard,
    private readonly read: (task: TaskRow) => Promise<RecoveryOutcome>,
    private readonly now: () => number = Date.now,
  ) {}
  async reconcile(id: string): Promise<ReconcileResult> {
    const result: ReconcileResult = {
      replayed: [],
      pendingUnknown: [],
      invalidated: [],
    };
    const inv = (
      await this.pool.query("SELECT status FROM investigations WHERE id=$1", [
        id,
      ])
    ).rows[0];
    if (!inv) throw new Error("Unknown investigation");
    if (inv.status === "cancelled") return result;
    const tasks = (
      await this.pool.query<TaskRow>(
        "SELECT * FROM tasks WHERE investigation_id=$1 ORDER BY id",
        [id],
      )
    ).rows;
    for (const task of tasks) {
      if (task.status === "invalidated") {
        result.invalidated.push(task.id);
        continue;
      }
      if (
        task.status !== "waiting" &&
        (task.status !== "running" ||
          !task.lease_expires ||
          task.lease_expires.getTime() > this.now())
      )
        continue;
      let outcome: RecoveryOutcome;
      try {
        outcome = await this.read(task);
      } catch {
        outcome = { state: "unknown" };
      }
      if (
        outcome.state === "completed" &&
        (await this.board.recoverArtifact(task.id, outcome.artifact))
      ) {
        result.replayed.push(task.id);
        continue;
      }
      await this.pool.query(
        "UPDATE tasks SET status='waiting' WHERE id=$1 AND status IN ('running','waiting')",
        [task.id],
      );
      const charges = await this.pool.query(
        "SELECT id FROM budget_attempts WHERE account_id=$1 AND status='reserved' AND dispatched_at IS NOT NULL",
        [id],
      );
      for (const charge of charges.rows)
        await new BudgetLedger(this.pool).markUnknown(charge.id);
      result.pendingUnknown.push(task.id);
    }
    if (result.pendingUnknown.length)
      await this.pool.query(
        "UPDATE investigations SET status='paused_budget' WHERE id=$1 AND status IN ('running','queued')",
        [id],
      );
    if (result.replayed.length && !result.pendingUnknown.length)
      await this.pool.query(
        "UPDATE investigations SET status='queued' WHERE id=$1 AND status IN ('running','paused_budget') AND NOT EXISTS (SELECT 1 FROM tasks WHERE investigation_id=$1 AND status IN ('running','waiting'))",
        [id],
      );
    return result;
  }
}
