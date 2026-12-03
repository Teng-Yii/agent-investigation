import type { Pool } from "pg";
import { randomUUID, createHash } from "node:crypto";
import { access, assignee } from "./access.js";
import { transaction, type Database } from "./db.js";
import { TeamError, text, uuid, date } from "./errors.js";
import { redact } from "../materials/redaction.js";
export type IncidentState =
  | "open"
  | "in_progress"
  | "verifying"
  | "resolved"
  | "closed";
const transitions: Record<IncidentState, IncidentState[]> = {
  open: ["in_progress"],
  in_progress: ["verifying"],
  verifying: ["in_progress", "resolved"],
  resolved: ["in_progress", "closed"],
  closed: ["in_progress"],
};
export async function incident(
  db: Database,
  actor: string,
  id: string,
  write = false,
) {
  const row = (
    await db.query(
      "SELECT * FROM incidents WHERE id=$1" + (write ? " FOR UPDATE" : ""),
      [uuid(id)],
    )
  ).rows[0];
  if (!row) throw new TeamError("NOT_FOUND", "故障不存在");
  await access(db, actor, row.project_id, write);
  return row;
}
export function revision(row: { revision: number }, expected: unknown) {
  if (!Number.isSafeInteger(expected) || row.revision !== expected)
    throw new TeamError("CONFLICT", "记录已更新，请刷新后重新核对");
}
export async function activity(
  db: Database,
  actor: string,
  id: string,
  kind: string,
  detail: unknown,
) {
  await db.query(
    "INSERT INTO incident_activity(incident_id,actor_id,kind,detail) VALUES($1,$2,$3,$4::jsonb)",
    [id, actor, kind, JSON.stringify(detail)],
  );
}
export async function changed(db: Database, id: string) {
  await db.query(
    "UPDATE incidents SET revision=revision+1,updated_at=now() WHERE id=$1",
    [id],
  );
}
const safe = (value: unknown, label: string, max = 4000) =>
  redact(text(value, label, max));
export interface NewIncident {
  title: string;
  impact: string;
  service: string;
  environment: string;
  version: string;
  severity: string;
  ownerId: string;
  occurredAt: string;
}
export class IncidentService {
  constructor(private pool: Pool) {}
  async create(
    actor: string,
    project: string,
    input: NewIncident,
    client?: Database,
  ) {
    const create = async (db: Database) => {
      await access(db, actor, project, true);
      await assignee(db, project, input.ownerId);
      if (!["P1", "P2", "P3"].includes(input.severity))
        throw new TeamError("INVALID_INPUT", "影响级别不合法");
      const id = randomUUID();
      await db.query(
        "INSERT INTO incidents(id,project_id,title,impact,service,environment,version,severity,owner_id,created_by,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
        [
          id,
          project,
          safe(input.title, "标题", 200),
          safe(input.impact, "影响"),
          safe(input.service, "服务", 120),
          safe(input.environment, "环境", 120),
          safe(input.version, "版本", 120),
          input.severity,
          input.ownerId,
          actor,
          date(input.occurredAt),
        ],
      );
      await activity(db, actor, id, "created", {
        title: safe(input.title, "标题", 200),
      });
      return id;
    };
    return client ? create(client) : transaction(this.pool, create);
  }
  async list(actor: string, project: string) {
    await access(this.pool, actor, project);
    return (
      await this.pool.query(
        "SELECT i.*,u.display_name AS owner_name FROM incidents i JOIN team_users u ON u.id=i.owner_id WHERE project_id=$1 ORDER BY updated_at DESC LIMIT 100",
        [project],
      )
    ).rows;
  }
  async get(actor: string, id: string) {
    const row = await incident(this.pool, actor, id);
    const [actions, retros, events, materials, runs] = await Promise.all([
      this.pool.query(
        "SELECT a.*,u.display_name AS owner_name FROM incident_actions a JOIN team_users u ON u.id=a.owner_id WHERE incident_id=$1 ORDER BY a.created_at",
        [id],
      ),
      this.pool.query(
        "SELECT * FROM incident_retrospectives WHERE incident_id=$1 ORDER BY revision DESC",
        [id],
      ),
      this.pool.query(
        "SELECT a.*,u.display_name AS actor_name FROM incident_activity a JOIN team_users u ON u.id=a.actor_id WHERE incident_id=$1 ORDER BY seq DESC LIMIT 200",
        [id],
      ),
      this.pool.query(
        "SELECT m.id,m.name,m.hash,m.revision,m.kind,m.scope,im.source FROM incident_materials im JOIN materials m ON m.id=im.material_id WHERE incident_id=$1 AND NOT m.deleted ORDER BY im.created_at",
        [id],
      ),
      this.pool.query(
        `SELECT i.id,i.status,i.question,i.created_at,
                CASE WHEN r.created_by=$2 THEN r.request_key END AS "requestKey"
         FROM incident_investigations r JOIN investigations i ON i.id=r.investigation_id
         WHERE r.incident_id=$1 ORDER BY r.created_at DESC`,
        [id, actor],
      ),
    ]);
    return {
      ...row,
      actions: actions.rows,
      retrospectives: retros.rows,
      activities: events.rows,
      materials: materials.rows,
      investigations: runs.rows,
    };
  }
  async transition(
    actor: string,
    id: string,
    expected: number,
    next: IncidentState,
    note: unknown,
  ) {
    return transaction(this.pool, async (db) => {
      const row = await incident(db, actor, id, true);
      revision(row, expected);
      const reason = safe(note, "状态说明");
      if (!transitions[row.status as IncidentState].includes(next))
        throw new TeamError("INVALID_STATE", "不允许跳过处理和验证阶段");
      if (
        next === "verifying" &&
        !(
          await db.query(
            "SELECT id FROM incident_actions WHERE incident_id=$1 AND kind='mitigation' AND status='done' AND completed_at >= COALESCE((SELECT max(created_at) FROM incident_activity WHERE incident_id=$1 AND kind='status.in_progress'),'epoch')",
            [id],
          )
        ).rowCount
      )
        throw new TeamError("INVALID_STATE", "请先记录已执行的处理及证据");
      if (
        next === "closed" &&
        !(
          await db.query(
            "SELECT id FROM incident_retrospectives WHERE incident_id=$1 AND created_at >= COALESCE((SELECT max(created_at) FROM incident_activity WHERE incident_id=$1 AND kind='status.resolved'),'epoch')",
            [id],
          )
        ).rowCount
      )
        throw new TeamError("INVALID_STATE", "恢复后需确认本次复盘再关闭");
      await db.query(
        "UPDATE incidents SET status=$2,revision=revision+1,updated_at=now(),resolved_at=CASE WHEN $2='resolved' THEN now() WHEN $2='in_progress' THEN NULL ELSE resolved_at END,closed_at=CASE WHEN $2='closed' THEN now() ELSE NULL END WHERE id=$1",
        [id, next],
      );
      await activity(db, actor, id, "status." + next, {
        from: row.status,
        note: reason,
      });
    });
  }
  async revise(
    actor: string,
    id: string,
    expected: number,
    input: NewIncident & { reason: string },
  ) {
    return transaction(this.pool, async (db) => {
      const row = await incident(db, actor, id, true);
      revision(row, expected);
      if (row.status !== "open" && row.status !== "in_progress")
        throw new TeamError(
          "INVALID_STATE",
          "处理中才能更正范围；恢复或关闭后请先重新打开",
        );
      const reason = safe(input.reason, "更正原因");
      await db.query(
        "UPDATE incidents SET title=$2,impact=$3,service=$4,environment=$5,version=$6,occurred_at=$7 WHERE id=$1",
        [
          id,
          safe(input.title, "标题", 200),
          safe(input.impact, "影响"),
          safe(input.service, "服务", 120),
          safe(input.environment, "环境", 120),
          safe(input.version, "版本", 120),
          date(input.occurredAt),
        ],
      );
      await changed(db, id);
      await activity(db, actor, id, "scope.corrected", {
        reason,
        previous: {
          environment: row.environment,
          version: row.version,
          occurredAt: row.occurred_at,
        },
        current: {
          environment: safe(input.environment, "环境", 120),
          version: safe(input.version, "版本", 120),
        },
      });
    });
  }
  async assign(actor: string, id: string, expected: number, owner: string) {
    return transaction(this.pool, async (db) => {
      const row = await incident(db, actor, id, true);
      revision(row, expected);
      await assignee(db, row.project_id, owner);
      await db.query("UPDATE incidents SET owner_id=$2 WHERE id=$1", [
        id,
        owner,
      ]);
      await changed(db, id);
      await activity(db, actor, id, "assigned", { owner });
    });
  }
  async addAction(
    actor: string,
    id: string,
    input: { kind: string; title: string; ownerId: string; dueAt?: string },
  ) {
    return transaction(this.pool, async (db) => {
      const row = await incident(db, actor, id, true);
      await assignee(db, row.project_id, input.ownerId);
      if (!["mitigation", "improvement"].includes(input.kind))
        throw new TeamError("INVALID_INPUT", "行动类型不合法");
      if (row.status === "closed" && input.kind === "mitigation")
        throw new TeamError("INVALID_STATE", "请先重新打开故障");
      const action = randomUUID();
      await db.query(
        "INSERT INTO incident_actions(id,incident_id,kind,title,owner_id,due_at) VALUES($1,$2,$3,$4,$5,$6)",
        [
          action,
          id,
          input.kind,
          safe(input.title, "行动标题", 200),
          input.ownerId,
          input.dueAt ? date(input.dueAt) : null,
        ],
      );
      await changed(db, id);
      await activity(db, actor, id, "action.created", {
        id: action,
        title: safe(input.title, "行动标题", 200),
      });
      return action;
    });
  }
  async completeAction(
    actor: string,
    id: string,
    actionId: string,
    result: unknown,
    evidence: unknown,
  ) {
    return transaction(this.pool, async (db) => {
      await incident(db, actor, id, true);
      const resultText = safe(result, "执行结果"),
        evidenceText = safe(evidence, "验证材料或记录");
      const out = await db.query(
        "UPDATE incident_actions SET status='done',result=$3,evidence=$4,completed_at=now() WHERE id=$1 AND incident_id=$2 AND status='open' RETURNING id",
        [uuid(actionId), id, resultText, evidenceText],
      );
      if (!out.rowCount) throw new TeamError("CONFLICT", "行动不存在或已完成");
      await changed(db, id);
      await activity(db, actor, id, "action.completed", {
        id: actionId,
        result: resultText,
        evidence: evidenceText,
      });
    });
  }
  async saveRetrospective(
    actor: string,
    id: string,
    expected: number,
    input: {
      summary: string;
      causeStatus: string;
      cause: string;
      lessons: string;
      investigationId?: string;
    },
  ) {
    return transaction(this.pool, async (db) => {
      const row = await incident(db, actor, id, true);
      revision(row, expected);
      if (!["resolved", "closed"].includes(row.status))
        throw new TeamError("INVALID_STATE", "恢复后再确认复盘");
      if (!["supported", "unknown", "rejected"].includes(input.causeStatus))
        throw new TeamError("INVALID_INPUT", "原因判断不合法");
      let investigationSnapshot = null;
      if (input.investigationId) {
        const run = (
          await db.query(
            "SELECT i.id,i.scope,i.status,i.run_id,i.report FROM investigations i JOIN incident_investigations r ON r.investigation_id=i.id WHERE i.id=$1 AND r.incident_id=$2 FOR SHARE OF i",
            [uuid(input.investigationId), id],
          )
        ).rows[0];
        if (!run || ["queued", "running"].includes(run.status))
          throw new TeamError("INVALID_INPUT", "依据调查须属于此故障且已结束");
        investigationSnapshot = {
          id: run.id,
          scope: run.scope,
          status: run.status,
          runId: run.run_id,
          reportHash: createHash("sha256")
            .update(JSON.stringify(run.report))
            .digest("hex"),
        };
      }
      const scopeSnapshot = {
        project: row.project_id,
        title: row.title,
        service: row.service,
        environment: row.environment,
        version: row.version,
        occurredAt: row.occurred_at.toISOString(),
        incidentRevision: row.revision,
      };
      const rid = randomUUID();
      await db.query(
        "INSERT INTO incident_retrospectives(id,incident_id,revision,summary,cause_status,cause,lessons,confirmed_by,scope_snapshot,investigation_id,investigation_snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11::jsonb)",
        [
          rid,
          id,
          row.revision,
          safe(input.summary, "复盘总结"),
          input.causeStatus,
          safe(input.cause, "原因说明"),
          safe(input.lessons, "改进总结"),
          actor,
          JSON.stringify(scopeSnapshot),
          input.investigationId || null,
          JSON.stringify(investigationSnapshot),
        ],
      );
      await changed(db, id);
      await activity(db, actor, id, "retrospective.confirmed", {
        id: rid,
        rootCause: input.causeStatus,
      });
      return rid;
    });
  }
}
