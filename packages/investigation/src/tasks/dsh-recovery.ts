import { plainModelReport } from "../report/quality.js";
import { requiresClassifiedRelations } from "../report/relations.js";
import type { Context } from "@deepseek-ai/cordis";
import type { Pool } from "pg";
import type { TaskRow } from "./types.js";
import type { RecoveryOutcome } from "./reconcile.js";
import type { MaterialStore } from "../materials/store.js";
import {
  inspectSession,
  validatedSessionReport,
} from "../runtime/session-recovery.js";
import {
  materialInputs,
  roleMaterials,
  matchesMaterials,
  validateTaskReport,
  type RecoveryContract,
} from "./report-contract.js";
export async function readTaskRecovery(
  ctx: Context,
  pool: Pool,
  materials: MaterialStore,
  task: TaskRow,
  contract: RecoveryContract = "zh-CN-v1",
): Promise<RecoveryOutcome> {
  const inv = (
    await pool.query(
      "SELECT scope,material_ids,status,run_id FROM investigations WHERE id=$1",
      [task.investigation_id],
    )
  ).rows[0];
  if (
    !inv ||
    inv.status === "cancelled" ||
    inv.scope.revision !== task.scope_revision ||
    !task.attempt_id
  )
    return { state: "unknown" };
  const binding = (
    await pool.query(
      "SELECT session_id,material_ids,run_id FROM investigation_sessions WHERE task_id=$1 AND attempt_id=$2",
      [task.id, task.attempt_id],
    )
  ).rows[0];
  if (
    !binding ||
    binding.run_id !== inv.run_id ||
    (task.role !== "code" && task.role !== "log")
  )
    return { state: "unknown" };
  const selected = materialInputs(
    await Promise.all(
      (inv.material_ids as string[]).map((id) => materials.get(id)),
    ),
  );
  const assigned = roleMaterials(selected, task.role);
  const bound = binding.material_ids as string[];
  if (
    !matchesMaterials(task.request_key, assigned) ||
    !bound?.length ||
    bound.length !== assigned.length ||
    assigned.some((m) => !bound.includes(m.id))
  )
    return { state: "unknown" };
  const saved = await inspectSession(ctx, binding.session_id);
  if (saved.state !== "completed") return { state: "unknown" };
  const fees = await pool.query(
    "SELECT status FROM budget_attempts WHERE quote->>'sessionId'=$1 AND dispatched_at IS NOT NULL",
    [binding.session_id],
  );
  if (!fees.rowCount || fees.rows.some((r) => r.status !== "settled"))
    return { state: "unknown" };
  const report = await validatedSessionReport(
    saved,
    async (candidate) =>
      (
        await validateTaskReport(
          candidate,
          inv.scope,
          materials,
          bound,
          contract,
          requiresClassifiedRelations(saved.metadata?.reviewContract),
        )
      ).valid,
  );
  if (!report) return { state: "unknown" };
  return {
    state: "completed",
    artifact: {
      taskId: task.id,
      attemptId: task.attempt_id,
      scopeRevision: task.scope_revision,
      claims: report.facts,
      evidence: [...report.facts, ...report.hypotheses].flatMap(
        (c) => c.evidence,
      ),
      openQuestions: report.missing,
      report: plainModelReport(report),
    },
  };
}
