import type { Pool } from "pg";

/** SQL expression for a trusted investigation ID placeholder or column. */
export function teamDispatchAllowedSql(
  investigationId: string,
  allowUnbound = false,
): string {
  return `(
    EXISTS (
      SELECT 1 FROM incident_investigations r JOIN incidents incident ON incident.id=r.incident_id
      JOIN team_members m ON m.project_id=incident.project_id AND m.user_id=r.created_by
      JOIN team_users u ON u.id=m.user_id
      WHERE r.investigation_id=${investigationId}
        AND m.role<>'viewer' AND NOT u.disabled AND incident.status<>'closed'
        AND NOT EXISTS (
          SELECT 1 FROM personal_memory_runs binding JOIN investigations current_run ON current_run.id=binding.investigation_id
          WHERE binding.investigation_id=r.investigation_id AND binding.scope_revision=(current_run.scope->>'revision')::integer
          AND (incident.project_id::text<>current_run.scope->>'project' OR incident.environment<>current_run.scope->>'environment' OR
            NOT EXISTS (SELECT 1 FROM team_members current_member JOIN team_users current_actor ON current_actor.id=current_member.user_id
            WHERE current_member.project_id=incident.project_id AND current_actor.id=binding.actor_id
              AND current_member.role<>'viewer' AND NOT current_actor.disabled))
        )
        AND NOT EXISTS (
          SELECT 1 FROM investigation_sources b JOIN data_sources s ON s.id=b.source_id
          WHERE b.investigation_id=r.investigation_id
            AND (NOT s.enabled OR s.revision<>b.source_revision
              OR s.project_id<>incident.project_id OR s.environment<>incident.environment)
        )
    )
    ${allowUnbound ? `OR NOT EXISTS (SELECT 1 FROM incident_investigations r WHERE r.investigation_id=${investigationId})` : ""}
  )`;
}

/** Check the actor and current source revisions at dispatch and publication. */
export async function teamDispatchAllowed(
  db: Pick<Pool, "query">,
  investigationId: string,
  { allowUnbound = false } = {},
): Promise<boolean> {
  return (
    await db.query<{ allowed: boolean }>(
      `SELECT ${teamDispatchAllowedSql("$1", allowUnbound)} AS allowed`,
      [investigationId],
    )
  ).rows[0].allowed;
}
