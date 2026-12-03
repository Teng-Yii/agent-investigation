import type { Pool } from "pg";
import { redact } from "../materials/store.js";
const affectedSql = `SELECT DISTINCT i.id FROM investigations i WHERE $1::uuid=ANY(i.material_ids)
 OR EXISTS(SELECT 1 FROM investigation_sessions s WHERE s.investigation_id=i.id AND $1::uuid=ANY(s.material_ids))
 OR EXISTS(SELECT 1 FROM memory_experiences e WHERE e.investigation_id=i.id AND e.evidence @> $2::jsonb)
 OR EXISTS(SELECT 1 FROM investigation_sessions s JOIN memory_consumptions c ON c.session_id=s.session_id JOIN memory_experiences e ON e.id=c.experience_id WHERE s.investigation_id=i.id AND e.evidence @> $2::jsonb)
 OR EXISTS(SELECT 1 FROM investigation_report_history h WHERE h.investigation_id=i.id AND jsonb_path_exists(h.report,'$.**.materialId ? (@ == $id)',jsonb_build_object('id',$1::text)))`;
export interface WithdrawalResult {
  state: "withdrawn";
  auditRetained: true;
  affected: string[];
}
export class MaterialWithdrawal {
  constructor(
    private readonly pool: Pool,
    private readonly cancelRuntime: (id: string) => Promise<void>,
  ) {}
  async withdrawMaterial(
    id: string,
    reason: string,
  ): Promise<WithdrawalResult> {
    if (!/^[0-9a-f-]{36}$/i.test(id) || !reason.trim() || reason.length > 2000)
      throw new Error("Invalid withdrawal request");
    const match = JSON.stringify([{ materialId: id }]);
    const db = await this.pool.connect();
    let cancelNeeded = true;
    try {
      await db.query("BEGIN");
      const material = (
        await db.query(
          "SELECT deleted,withdrawal_cancel_applied FROM materials WHERE id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (!material) throw new Error("Unknown material");
      if (material.deleted) {
        cancelNeeded = !material.withdrawal_cancel_applied;
      } else {
        const affected = (await db.query(affectedSql, [id, match])).rows.map(
          (r) => r.id,
        );
        if (affected.length) {
          await db.query(
            "SELECT id FROM investigations WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE",
            [affected],
          );
          const experiences = (
            await db.query(
              "SELECT * FROM memory_experiences WHERE investigation_id=ANY($1::text[]) ORDER BY id FOR UPDATE",
              [affected],
            )
          ).rows;
          await db.query(
            "UPDATE investigations SET scope=jsonb_set(scope,'{revision}',to_jsonb((scope->>'revision')::integer+1)),material_ids=array_remove(material_ids,$2::uuid),status=CASE WHEN status='cancelled' THEN 'cancelled' ELSE 'waiting_user' END,report=NULL,error='Source withdrawn' WHERE id=ANY($1::text[])",
            [affected, id],
          );
          await db.query(
            "UPDATE tasks SET status='invalidated' WHERE investigation_id=ANY($1::text[]) AND status<>'cancelled'",
            [affected],
          );
          await db.query(
            "UPDATE task_artifacts SET valid=false WHERE task_id IN(SELECT id FROM tasks WHERE investigation_id=ANY($1::text[]))",
            [affected],
          );
          await db.query(
            "UPDATE memory_observations SET active=false,inactive_reason='source withdrawn' WHERE investigation_id=ANY($1::text[])",
            [affected],
          );
          await db.query(
            "UPDATE investigation_report_history SET source_withdrawn=true WHERE investigation_id=ANY($1::text[])",
            [affected],
          );
          for (const e of experiences) {
            await db.query(
              "UPDATE memory_experiences SET status='retracted',revision=revision+1,reason=$2 WHERE id=$1",
              [e.id, "Source withdrawn: " + redact(reason)],
            );
            const updated = (
              await db.query("SELECT * FROM memory_experiences WHERE id=$1", [
                e.id,
              ])
            ).rows[0];
            await db.query(
              "INSERT INTO memory_revisions(experience_id,revision,snapshot) VALUES($1,$2,$3::jsonb)",
              [e.id, updated.revision, JSON.stringify(updated)],
            );
            await db.query(
              "INSERT INTO memory_pending(experience_id,requested_revision) VALUES($1,$2) ON CONFLICT(experience_id) DO UPDATE SET requested_revision=EXCLUDED.requested_revision",
              [e.id, updated.revision],
            );
          }
        }
        // Retain the redacted source and histories intentionally; this is withdrawal, not physical erasure.
        await db.query(
          "UPDATE materials SET deleted=true,withdrawn_at=now(),withdrawal_reason=$2,withdrawal_cancel_applied=false WHERE id=$1",
          [id, redact(reason)],
        );
      }
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
    const affected = (await this.pool.query(affectedSql, [id, match])).rows.map(
      (r) => r.id,
    );
    if (cancelNeeded) {
      await Promise.all(affected.map((inv) => this.cancelRuntime(inv)));
      await this.pool.query(
        "UPDATE materials SET withdrawal_cancel_applied=true WHERE id=$1",
        [id],
      );
    }
    return { state: "withdrawn", auditRetained: true, affected };
  }
}
