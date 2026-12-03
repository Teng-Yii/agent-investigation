import { MemoryDependencies } from "../memory/dependencies.js";
import type { Pool } from "pg";
import type { BudgetScope } from "../budget/types.js";
export async function resolveBudgetScope(
  pool: Pool,
  sessionId: string,
  now = Date.now(),
): Promise<BudgetScope | undefined> {
  const { rows } = await pool.query(
    `SELECT s.investigation_id,s.scope_revision,s.task_id,s.attempt_id,
 s.run_id AS session_run,i.run_id,i.deadline_at,b.parent_id,i.scope,i.status,EXISTS(SELECT 1 FROM unnest(i.material_ids) ids(id) LEFT JOIN materials m ON m.id=ids.id WHERE m.id IS NULL OR m.deleted) AS invalid_source,t.status AS task_status,t.attempt_id AS task_attempt,t.lease_expires
 FROM investigation_sessions s JOIN investigations i ON i.id=s.investigation_id JOIN budget_accounts b ON b.id=i.id LEFT JOIN tasks t ON t.id=s.task_id WHERE s.session_id=$1`,
    [sessionId],
  );
  const r = rows[0];
  if (
    !r ||
    r.invalid_source ||
    r.status !== "running" ||
    r.scope_revision !== r.scope.revision ||
    r.session_run !== r.run_id ||
    (r.deadline_at && r.deadline_at.getTime() <= now)
  )
    return undefined;
  if (
    r.task_id &&
    (r.task_status !== "running" ||
      r.task_attempt !== r.attempt_id ||
      !r.lease_expires ||
      r.lease_expires.getTime() <= now)
  )
    return undefined;
  if (await new MemoryDependencies(pool).invalid(r.investigation_id))
    return undefined;
  return {
    investigationId: r.investigation_id,
    scopeRevision: r.scope_revision,
    ...(r.parent_id ? { experimentId: r.parent_id } : {}),
  };
}
