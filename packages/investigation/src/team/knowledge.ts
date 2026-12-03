import type { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { access } from "./access.js";
import { transaction } from "./db.js";
import { incident, activity } from "./incidents.js";
import { TeamError, text, uuid } from "./errors.js";
import { redact } from "../materials/redaction.js";
// Manual conclusions reference an immutable retrospective, never an invented model run.
export class TeamKnowledge {
  constructor(private pool: Pool) {}
  async confirm(actor: string, id: string, retroId: string, outcome: unknown) {
    return transaction(this.pool, async (db) => {
      const inv = await incident(db, actor, id, true);
      if (!["resolved", "closed"].includes(inv.status))
        throw new TeamError("INVALID_STATE", "故障恢复后才能发布经验");
      if (
        !(
          await db.query(
            "SELECT 1 FROM incident_retrospectives WHERE id=$1 AND incident_id=$2",
            [uuid(retroId), id],
          )
        ).rowCount
      )
        throw new TeamError("NOT_FOUND", "复盘不属于此故障");
      const key = randomUUID();
      const result = await db.query(
        "INSERT INTO incident_knowledge(id,incident_id,retrospective_id,status,outcome,confirmed_by) VALUES($1,$2,$3,'confirmed',$4,$5) ON CONFLICT(retrospective_id) DO NOTHING RETURNING *",
        [key, id, retroId, redact(text(outcome, "核实结果")), actor],
      );
      if (!result.rowCount)
        throw new TeamError("CONFLICT", "此复盘已有经验，请先核对历史");
      await db.query(
        "INSERT INTO incident_knowledge_history VALUES($1,1,$2::jsonb,$3,now())",
        [key, JSON.stringify(result.rows[0]), actor],
      );
      await activity(db, actor, id, "knowledge.confirmed", { id: key });
      return key;
    });
  }
  async retract(
    actor: string,
    id: string,
    key: string,
    expected: number,
    reason: unknown,
  ) {
    return transaction(this.pool, async (db) => {
      await incident(db, actor, id, true);
      const note = redact(text(reason, "撤回原因"));
      const row = (
        await db.query(
          "UPDATE incident_knowledge SET status='retracted',revision=revision+1 WHERE id=$1 AND incident_id=$2 AND revision=$3 AND status='confirmed' RETURNING *",
          [uuid(key), id, expected],
        )
      ).rows[0];
      if (!row) throw new TeamError("CONFLICT", "经验不存在或版本已变化");
      await db.query(
        "INSERT INTO incident_knowledge_history VALUES($1,$2,$3::jsonb,$4,now())",
        [key, row.revision, JSON.stringify(row), actor],
      );
      await activity(db, actor, id, "knowledge.retracted", {
        id: key,
        reason: note,
      });
    });
  }
  async search(actor: string, project: string, query: string) {
    await access(this.pool, actor, project);
    if (typeof query !== "string" || query.length > 200)
      throw new TeamError("INVALID_INPUT", "查询不合法");
    const pattern = "%" + query.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
    return (
      await this.pool.query(
        "SELECT k.*,r.scope_snapshot->>'title' AS title,r.scope_snapshot->>'environment' AS environment,r.scope_snapshot->>'version' AS version,r.scope_snapshot,r.investigation_id,r.investigation_snapshot,r.cause_status FROM incident_knowledge k JOIN incidents i ON i.id=k.incident_id JOIN incident_retrospectives r ON r.id=k.retrospective_id WHERE i.project_id=$1 AND k.status='confirmed' AND k.outcome ILIKE $2 ORDER BY k.created_at DESC LIMIT 50",
        [project, pattern],
      )
    ).rows;
  }
}
