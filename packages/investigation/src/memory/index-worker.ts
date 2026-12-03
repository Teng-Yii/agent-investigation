import type { Pool } from "pg";
import { eligibleSql } from "./search.js";
import { confirmedSearchableSql } from "./knowledge.js";
export class MemoryIndexWorker {
  constructor(private readonly pool: Pool) {}
  async process(id: string, _requestedRevision?: number): Promise<void> {
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      const e = (
        await db.query(
          `SELECT e.*,(${eligibleSql}) AS eligible,${confirmedSearchableSql} AS searchable FROM memory_experiences e JOIN investigations origin ON origin.id=e.investigation_id WHERE e.id=$1 FOR UPDATE OF e`,
          [id],
        )
      ).rows[0];
      if (e) {
        if (e.eligible) {
          await db.query(
            "INSERT INTO memory_index(experience_id,revision,searchable,payload) VALUES($1,$2,$3,$4::jsonb) ON CONFLICT(experience_id) DO UPDATE SET revision=EXCLUDED.revision,searchable=EXCLUDED.searchable,payload=EXCLUDED.payload",
            [
              id,
              e.revision,
              e.searchable,
              JSON.stringify({ scope: e.scope, evidence: e.evidence }),
            ],
          );
        } else
          await db.query("DELETE FROM memory_index WHERE experience_id=$1", [
            id,
          ]);
        await db.query(
          "DELETE FROM memory_pending WHERE experience_id=$1 AND requested_revision<=$2",
          [id, e.revision],
        );
      }
      await db.query("COMMIT");
    } catch (e) {
      await db.query("ROLLBACK");
      await db
        .query(
          "UPDATE memory_pending SET attempts=attempts+1,last_error='Index update failed',next_attempt_at=now()+interval '1 second'*LEAST(30,POWER(2,LEAST(attempts,5))) WHERE experience_id=$1",
          [id],
        )
        .catch(() => {});
      throw e;
    } finally {
      db.release();
    }
  }
  async repairQueue(): Promise<void> {
    await this.pool.query(`WITH state AS (
 SELECT e.id,e.revision,idx.revision AS indexed_revision,idx.searchable IS DISTINCT FROM ${confirmedSearchableSql} AS content_changed,(${eligibleSql}) AS eligible FROM memory_experiences e
 JOIN investigations origin ON origin.id=e.investigation_id LEFT JOIN memory_index idx ON idx.experience_id=e.id)
 INSERT INTO memory_pending(experience_id,requested_revision) SELECT id,revision FROM state
 WHERE (eligible AND (indexed_revision IS NULL OR indexed_revision<>revision OR content_changed)) OR (NOT eligible AND indexed_revision IS NOT NULL)
 ON CONFLICT(experience_id) DO UPDATE SET requested_revision=GREATEST(memory_pending.requested_revision,EXCLUDED.requested_revision)`);
  }
  async drain(): Promise<void> {
    await this.repairQueue();
    const rows = (
      await this.pool.query(
        "SELECT experience_id FROM memory_pending WHERE next_attempt_at<=now() ORDER BY created_at LIMIT 100",
      )
    ).rows;
    for (const row of rows) {
      try {
        await this.process(row.experience_id);
      } catch {
        /* retain the per-record pending row; another record may progress */
      }
    }
  }
}
