import { eligibleSql } from "../memory/search.js";

// Traverse the pinned revisions used to produce the promoted experience. This
// also covers the interval before a withdrawal has propagated to derived rows.
const upstreamValid = `NOT EXISTS (
 WITH RECURSIVE lineage(kind,id,revision) AS (
   SELECT 'project'::text,e.id,e.revision
   UNION
   SELECT dep.* FROM lineage parent CROSS JOIN LATERAL (
     SELECT used.kind,used.id,used.revision FROM memory_experiences src
     JOIN investigation_sessions session ON session.investigation_id=src.investigation_id AND session.scope_revision=src.report_revision
     CROSS JOIN LATERAL (
       SELECT 'project' AS kind,c.experience_id AS id,c.revision FROM memory_consumptions c WHERE c.session_id=session.session_id
       UNION ALL SELECT 'global',c.memory_id,c.revision FROM global_memory_consumptions c WHERE c.session_id=session.session_id
     ) used WHERE parent.kind='project' AND src.id=parent.id AND src.revision=parent.revision
     UNION ALL SELECT 'project',g.source_experience_id,g.source_revision FROM personal_global_memory g
       WHERE parent.kind='global' AND g.id=parent.id AND g.revision=parent.revision AND g.source_experience_id IS NOT NULL
   ) dep
 )
 SELECT 1 FROM lineage dep WHERE
   (dep.kind='project' AND NOT EXISTS (
     SELECT 1 FROM memory_experiences e JOIN investigations origin ON origin.id=e.investigation_id
     WHERE e.id=dep.id AND e.revision=dep.revision AND ${eligibleSql}
       AND NOT EXISTS (SELECT 1 FROM investigation_report_history h WHERE h.investigation_id=origin.id
         AND h.scope_revision=e.report_revision AND h.source_withdrawn)))
   OR (dep.kind='global' AND NOT EXISTS (
     SELECT 1 FROM personal_global_memory g JOIN team_users u ON u.id=g.owner_id AND NOT u.disabled
     WHERE g.id=dep.id AND g.revision=dep.revision AND g.enabled
     AND (g.source_experience_id IS NULL OR EXISTS (
       SELECT 1 FROM memory_experiences src JOIN incident_investigations link ON link.investigation_id=src.investigation_id
       JOIN incidents item ON item.id=link.incident_id JOIN team_members m ON m.project_id=item.project_id
       WHERE src.id=g.source_experience_id AND src.scope->>'project'=item.project_id::text
         AND m.user_id=g.owner_id AND m.role<>'viewer'))))
)`;

// Both the internal link and the original evidence remain in the source project.
// Every reader rechecks the pinned source version, even if invalidation jobs have not run.
export const promotionOrigin = `FROM memory_experiences e
 JOIN investigations origin ON origin.id=e.investigation_id
 JOIN incident_investigations link ON link.investigation_id=origin.id
 JOIN incidents item ON item.id=link.incident_id
 JOIN team_members member ON member.project_id=item.project_id
 WHERE member.role<>'viewer' AND e.scope->>'project'=item.project_id::text
 AND ${upstreamValid}`;

// Scope and revision of the promoted experience cannot be edited through the global API.
export const globalSourceValid = `(g.source_experience_id IS NULL OR EXISTS (
 SELECT 1 ${promotionOrigin} AND e.id=g.source_experience_id AND e.revision=g.source_revision
 AND member.user_id=g.owner_id))`;

export const globalUsable = `g.enabled AND EXISTS (SELECT 1 FROM team_users owner WHERE owner.id=g.owner_id AND NOT owner.disabled)
 AND ${globalSourceValid}`;

// Continuations can be initiated by another member of the destination project.
export function privateHistoryVisibleSql(
  investigation: string,
  previous: string,
  current: string,
) {
  return `NOT EXISTS (
    SELECT 1 FROM investigation_sessions prior JOIN global_memory_consumptions c ON c.session_id=prior.session_id
    JOIN personal_global_memory g ON g.id=c.memory_id
    LEFT JOIN personal_memory_runs next_actor ON next_actor.investigation_id=prior.investigation_id
      AND next_actor.scope_revision=${current}
    WHERE prior.investigation_id=${investigation} AND prior.scope_revision=${previous}
    AND g.owner_id IS DISTINCT FROM next_actor.actor_id)`;
}
