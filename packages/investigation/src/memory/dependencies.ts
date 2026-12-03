import { transaction } from "../db/transaction.js";
import type { Pool, PoolClient } from "pg";
import type { Scope } from "../investigation/types.js";
import { memorySession } from "../personal/global-memory-runtime.js";
import {
  globalUsable,
  privateHistoryVisibleSql,
} from "../personal/global-memory-sql.js";
import { eligibleSql } from "./search.js";

/** The surrounding query aliases the consuming investigation as i. */
export function invalidMemoryAtRevisionSql(scopeRevisionSql: string): string {
  return `(EXISTS(SELECT 1 FROM investigation_sessions s JOIN memory_consumptions c ON c.session_id=s.session_id
   LEFT JOIN memory_experiences e ON e.id=c.experience_id LEFT JOIN investigations origin ON origin.id=e.investigation_id
   WHERE s.investigation_id=i.id AND s.scope_revision=${scopeRevisionSql} AND
   (e.id IS NULL OR origin.id IS NULL OR c.revision<>e.revision OR NOT (${eligibleSql})))
   OR EXISTS (SELECT 1 FROM investigation_sessions s JOIN global_memory_consumptions c ON c.session_id=s.session_id
   JOIN personal_global_memory g ON g.id=c.memory_id WHERE s.investigation_id=i.id AND s.scope_revision=${scopeRevisionSql}
   AND (c.revision<>g.revision OR NOT (${globalUsable}))))`;
}
export const invalidMemorySql = invalidMemoryAtRevisionSql(
  "(i.scope->>'revision')::integer",
);
const invalidHistory = `NOT h.source_withdrawn AND ${invalidMemoryAtRevisionSql("h.scope_revision")}`;
const invalidExperience = `candidate.status<>'retracted' AND ${invalidMemoryAtRevisionSql("candidate.report_revision")}`;

type Consumption = { id: string; revision: number };

export class MemoryDependencies {
  constructor(private readonly pool: Pool) {}
  async record(
    sessionId: string,
    hits: Consumption[],
    scope?: Scope,
  ): Promise<void> {
    return transaction(this.pool, async (db) => {
      if (scope) await memorySession(db, sessionId, scope);
      await this.recordHits(db, sessionId, hits);
    });
  }

  async inherit(
    sessionId: string,
    previous: { scopeRevision: number; runId: string },
  ): Promise<void> {
    return transaction(this.pool, async (db) => {
      const origin = (
        await db.query<{ id: string; usable: boolean }>(
          `SELECT i.id,NOT (h.source_withdrawn OR ${invalidMemoryAtRevisionSql("h.scope_revision")}) AS usable
           FROM investigation_sessions next JOIN investigations i ON i.id=next.investigation_id
           JOIN investigation_report_history h ON h.investigation_id=i.id
           WHERE next.session_id=$1 AND next.task_id IS NULL
             AND i.status='running' AND next.run_id=i.run_id
             AND next.scope_revision=(i.scope->>'revision')::integer
             AND h.scope_revision=$2 AND h.scope_revision<next.scope_revision
             AND ${privateHistoryVisibleSql("i.id", "h.scope_revision", "next.scope_revision")}
             AND h.run_key=$3 AND h.status IN ('completed','partial') FOR SHARE OF i`,
          [sessionId, previous.scopeRevision, previous.runId],
        )
      ).rows[0];
      if (!origin?.usable)
        throw Error(
          "Previous report or its memory dependencies are unavailable",
        );
      const { rows } = await db.query<Consumption>(
        `SELECT DISTINCT c.experience_id AS id,c.revision
         FROM investigation_sessions s JOIN memory_consumptions c ON c.session_id=s.session_id
         WHERE s.investigation_id=$1 AND s.scope_revision=$2
           AND (s.run_id IS NULL OR s.run_id::text=$3 OR 'recovery:'||s.run_id::text=$3)
         ORDER BY id,c.revision`,
        [origin.id, previous.scopeRevision, previous.runId],
      );
      await this.recordHits(db, sessionId, rows);
      const globals = (
        await db.query<Consumption>(
          `SELECT g.id,c.revision FROM investigation_sessions s JOIN global_memory_consumptions c ON c.session_id=s.session_id
         JOIN personal_global_memory g ON g.id=c.memory_id
         WHERE s.investigation_id=$1 AND s.scope_revision=$2
         AND (s.run_id IS NULL OR s.run_id::text=$3 OR 'recovery:'||s.run_id::text=$3)
         AND g.revision=c.revision AND ${globalUsable} FOR SHARE OF g`,
          [origin.id, previous.scopeRevision, previous.runId],
        )
      ).rows;
      await db.query(
        `INSERT INTO global_memory_consumptions(session_id,memory_id,revision)
        SELECT $1,v.id,v.rev FROM unnest($2::uuid[],$3::integer[]) AS v(id,rev) ON CONFLICT DO NOTHING`,
        [sessionId, globals.map((g) => g.id), globals.map((g) => g.revision)],
      );
      // A source can change between checking the report and locking its dependencies.
      if (
        (
          await db.query(
            `SELECT ${invalidMemoryAtRevisionSql("$2")} AS invalid FROM investigations i WHERE i.id=$1`,
            [origin.id, previous.scopeRevision],
          )
        ).rows[0]?.invalid
      )
        throw Error("Previous memory changed before consumption");
    });
  }

  private async recordHits(
    db: PoolClient,
    sessionId: string,
    hits: Consumption[],
  ): Promise<void> {
    for (const h of hits) {
      const e = (
        await db.query(
          `SELECT e.id,e.revision,(${eligibleSql}) AS eligible FROM memory_experiences e JOIN investigations origin ON origin.id=e.investigation_id WHERE e.id=$1 FOR SHARE OF e`,
          [h.id],
        )
      ).rows[0];
      if (!e || !e.eligible || e.revision !== h.revision)
        throw Error("Memory changed before consumption");
      await db.query(
        "INSERT INTO memory_consumptions(session_id,experience_id,revision) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
        [sessionId, h.id, h.revision],
      );
    }
  }
  async invalid(id: string): Promise<boolean> {
    return (
      (
        await this.pool.query(
          `SELECT ${invalidMemorySql} AS invalid FROM investigations i WHERE id=$1`,
          [id],
        )
      ).rows[0]?.invalid ?? false
    );
  }
  async invalidateConsumers(
    cancel: (id: string) => Promise<void>,
  ): Promise<string[]> {
    const affected: string[] = [];
    for (;;) {
      const db = await this.pool.connect();
      let ids: string[];
      try {
        await db.query("BEGIN");
        const consumers = (
          await db.query<{ id: string; current: boolean }>(
            `SELECT i.id,(${invalidMemorySql}) AS current FROM investigations i
             WHERE ${invalidMemorySql}
               OR EXISTS (SELECT 1 FROM investigation_report_history h WHERE h.investigation_id=i.id AND ${invalidHistory})
               OR EXISTS (SELECT 1 FROM memory_experiences candidate WHERE candidate.investigation_id=i.id AND ${invalidExperience})
             ORDER BY i.id FOR UPDATE OF i`,
          )
        ).rows;
        if (!consumers.length) {
          await db.query("COMMIT");
          break;
        }
        const consumerIds = consumers.map((row) => row.id);
        ids = consumers.filter((row) => row.current).map((row) => row.id);
        await db.query(
          `UPDATE investigation_report_history h SET source_withdrawn=true FROM investigations i
           WHERE i.id=h.investigation_id AND i.id=ANY($1::text[]) AND ${invalidHistory}`,
          [consumerIds],
        );
        const experiences = (
          await db.query(
            `UPDATE memory_experiences candidate SET revision=candidate.revision+1,status='retracted',reason='Consumed memory invalidated'
             FROM investigations i WHERE i.id=candidate.investigation_id
               AND i.id=ANY($1::text[]) AND ${invalidExperience} RETURNING candidate.*`,
            [consumerIds],
          )
        ).rows;
        if (ids.length) {
          await db.query(
            "UPDATE investigations SET scope=jsonb_set(scope,'{revision}',to_jsonb((scope->>'revision')::integer+1)),report=NULL,status=CASE WHEN status='cancelled' THEN 'cancelled' ELSE 'waiting_user' END,error='Consumed memory withdrawn or changed' WHERE id=ANY($1::text[])",
            [ids],
          );
          await db.query(
            "UPDATE tasks SET status='invalidated' WHERE investigation_id=ANY($1::text[]) AND status<>'cancelled'",
            [ids],
          );
          await db.query(
            "UPDATE task_artifacts SET valid=false WHERE task_id IN(SELECT id FROM tasks WHERE investigation_id=ANY($1::text[]))",
            [ids],
          );
          await db.query(
            "UPDATE memory_observations SET active=false,inactive_reason='consumed memory invalidated' WHERE investigation_id=ANY($1::text[])",
            [ids],
          );
        }
        for (const e of experiences) {
          await db.query(
            "INSERT INTO memory_revisions(experience_id,revision,snapshot) VALUES($1,$2,$3::jsonb)",
            [e.id, e.revision, JSON.stringify(e)],
          );
          await db.query(
            "INSERT INTO memory_pending(experience_id,requested_revision) VALUES($1,$2) ON CONFLICT(experience_id) DO UPDATE SET requested_revision=EXCLUDED.requested_revision",
            [e.id, e.revision],
          );
        }
        await db.query("COMMIT");
      } catch (e) {
        await db.query("ROLLBACK");
        throw e;
      } finally {
        db.release();
      }
      affected.push(...ids);
      await Promise.all(ids.map(cancel));
    }
    return affected;
  }
}
