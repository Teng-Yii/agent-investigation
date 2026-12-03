import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import type { Pool } from "pg";
import { transaction } from "../db/transaction.js";
import type { Scope } from "../investigation/types.js";
import { teamDispatchAllowedSql } from "../team/dispatch.js";
import type { Database } from "../team/db.js";
import { globalUsable } from "./global-memory-sql.js";

// Unbound evaluation runs retain only their scoped project-memory tools.
export async function memorySession(
  db: Database,
  sessionId: string,
  scope: Scope,
) {
  const row = (
    await db.query<{ actor: string | null }>(
      `SELECT binding.actor_id AS actor FROM investigation_sessions s
    JOIN investigations i ON i.id=s.investigation_id
    LEFT JOIN incident_investigations link ON link.investigation_id=i.id
    LEFT JOIN incidents item ON item.id=link.incident_id
    LEFT JOIN workbench_settings w ON w.investigation_id=i.id
    LEFT JOIN personal_memory_runs binding ON binding.investigation_id=i.id AND binding.scope_revision=s.scope_revision
    WHERE s.session_id=$1 AND i.status='running' AND i.scope->>'project'=$2 AND i.scope->>'environment'=$3
    AND s.scope_revision=$4 AND s.scope_revision=(i.scope->>'revision')::integer
    AND s.run_id IS NOT DISTINCT FROM i.run_id
    AND ((link.investigation_id IS NULL AND binding.actor_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM team_projects project WHERE project.id::text=$2))
      OR (link.investigation_id IS NOT NULL AND w.memory_enabled AND item.project_id::text=$2
      AND item.environment=$3 AND ${teamDispatchAllowedSql("i.id")}))`,
      [sessionId, scope.project, scope.environment, scope.revision],
    )
  ).rows[0];
  if (!row) throw Error("Memory session or authorization changed");
  return row.actor;
}

export async function globalMemoryTool(
  pool: Pool,
  sessionId: string,
  scope: Scope,
): Promise<ToolDefinition | undefined> {
  const actor = await memorySession(pool, sessionId, scope);
  if (
    !actor ||
    !(
      await pool.query(
        `SELECT 1 FROM personal_global_memory g WHERE g.owner_id=$1 AND ${globalUsable} LIMIT 1`,
        [actor],
      )
    ).rowCount
  )
    return;
  return {
    name: "memory_global",
    description:
      "Read up to five cross-project methods explicitly authored by the current user. Optional literal search over title and method. Historical guidance only: verify against current material. These methods have no material IDs and cannot serve as evidence.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", minLength: 1, maxLength: 200 } },
      additionalProperties: false,
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted();
      const query = (args as { query?: unknown })?.query;
      if (
        query !== undefined &&
        (typeof query !== "string" ||
          !query.trim() ||
          query.length > 200 ||
          query.includes("\u0000"))
      )
        throw Error("Invalid memory query");
      return transaction(pool, async (db) => {
        if ((await memorySession(db, sessionId, scope)) !== actor)
          throw Error("Memory session or authorization changed");
        const hits = (
          await db.query<{
            id: string;
            revision: number;
            title: string;
            content: string;
            source_id: string | null;
          }>(
            `SELECT g.id,g.revision,g.title,g.content,g.source_experience_id AS source_id FROM personal_global_memory g
          WHERE g.owner_id=$1 AND ${globalUsable} AND strpos(lower(g.title||' '||g.content),lower($2))>0
          ORDER BY g.updated_at DESC,g.id LIMIT 5 FOR SHARE OF g`,
            [actor, typeof query === "string" ? query.trim() : ""],
          )
        ).rows;
        const ids = hits.map((hit) => hit.id);
        const sources = hits.flatMap((hit) =>
          hit.source_id ? [hit.source_id] : [],
        );
        if (sources.length) {
          // Serialize the consumption with withdrawal of the promoted source.
          await db.query(
            "SELECT id FROM memory_experiences WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE",
            [sources],
          );
          const valid = await db.query(
            `SELECT g.id FROM personal_global_memory g
            WHERE g.id=ANY($1::uuid[]) AND ${globalUsable}`,
            [ids],
          );
          if (valid.rowCount !== hits.length)
            throw Error("Memory changed before consumption");
        }
        if (hits.length) {
          await db.query(
            `INSERT INTO global_memory_consumptions(session_id,memory_id,revision)
            SELECT $1,v.id,v.rev FROM unnest($2::uuid[],$3::integer[]) AS v(id,rev) ON CONFLICT DO NOTHING`,
            [sessionId, ids, hits.map((h) => h.revision)],
          );
        }
        return hits.map(({ id, revision, title, content }) => ({
          id,
          revision,
          title,
          content,
          scope: "global",
          historical: true,
        }));
      });
    },
  };
}
