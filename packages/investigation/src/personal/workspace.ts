import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { access, TeamDirectory } from "../team/access.js";
import { transaction } from "../team/db.js";
import { TeamError, date, text, uuid } from "../team/errors.js";
import { IncidentService } from "../team/incidents.js";
import { redact } from "../materials/redaction.js";

export interface PersonalDraft {
  projectId: string;
  requestKey: string;
  question: string;
  environment: string;
  version: string;
  timeStart: string;
}
export class PersonalWorkspace {
  constructor(
    private pool: Pool,
    private mode: "manual" | "demo" | "real" = "manual",
  ) {}

  async ensure(actor: string) {
    uuid(actor);
    const chosen = await transaction(this.pool, async (db) => {
      const user = (
        await db.query(
          "SELECT is_admin FROM team_users WHERE id=$1 AND NOT disabled FOR UPDATE",
          [actor],
        )
      ).rows[0];
      if (!user) throw new TeamError("FORBIDDEN", "账号不可用");
      let projectId = (
        await db.query(
          "SELECT project_id FROM personal_workspaces WHERE user_id=$1",
          [actor],
        )
      ).rows[0]?.project_id as string | undefined;
      if (projectId) await access(db, actor, projectId);
      else if (user.is_admin) {
        projectId = randomUUID();
        await db.query(
          "INSERT INTO team_projects(id,name) VALUES($1,'个人工作区')",
          [projectId],
        );
        await db.query(
          "INSERT INTO team_members(project_id,user_id,role) VALUES($1,$2,'admin')",
          [projectId, actor],
        );
        await db.query(
          "INSERT INTO personal_workspaces(user_id,project_id) VALUES($1,$2)",
          [actor, projectId],
        );
      } else {
        projectId = (
          await db.query(
            "SELECT p.id FROM team_projects p JOIN team_members m ON m.project_id=p.id WHERE m.user_id=$1 ORDER BY p.created_at LIMIT 1",
            [actor],
          )
        ).rows[0]?.id;
      }
      let demoPeriod: string | null = null;
      if (this.mode === "demo" && user.is_admin) {
        demoPeriod = "personal-demo-" + actor;
        const existing = (
          await db.query(
            "SELECT p.synthetic,p.created_by FROM team_budget_periods p WHERE p.period=$1",
            [demoPeriod],
          )
        ).rows[0];
        if (existing && (!existing.synthetic || existing.created_by !== actor))
          throw new TeamError("CONFLICT", "模拟周期名称已占用，请核对预算配置");
        if (!existing) {
          const account = "team-" + demoPeriod;
          await db.query(
            "INSERT INTO budget_accounts(id,currency,unit_scale,limit_units,max_calls) VALUES($1,'CNY',6,10000000,1000)",
            [account],
          );
          await db.query(
            "INSERT INTO team_budget_periods(period,account_id,created_by,synthetic) VALUES($1,$2,$3,true)",
            [demoPeriod, account, actor],
          );
        }
      }
      return { projectId: projectId ?? "", demoPeriod };
    });
    return {
      ...chosen,
      projects: await new TeamDirectory(this.pool).list(actor),
    };
  }

  async draft(actor: string, input: PersonalDraft): Promise<string> {
    uuid(actor);
    uuid(input.projectId);
    uuid(input.requestKey);
    const payload = {
      projectId: input.projectId,
      question: redact(text(input.question, "调查问题", 8000)),
      environment: redact(text(input.environment, "环境", 120)),
      version: redact(text(input.version, "版本", 120)),
      timeStart: date(input.timeStart),
    };
    const hash = createHash("sha256")
      .update(JSON.stringify(payload))
      .digest("hex");
    return transaction(this.pool, async (db) => {
      await access(db, actor, input.projectId, true);
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        "personal-draft:" + actor + ":" + input.requestKey,
      ]);
      const previous = (
        await db.query(
          "SELECT incident_id,request_hash FROM personal_draft_requests WHERE actor_id=$1 AND request_key=$2",
          [actor, input.requestKey],
        )
      ).rows[0];
      if (previous) {
        if (previous.request_hash !== hash)
          throw new TeamError("CONFLICT", "幂等标识已用于不同调查");
        return previous.incident_id as string;
      }
      const incidentId = await new IncidentService(this.pool).create(
        actor,
        input.projectId,
        {
          title: payload.question.slice(0, 200),
          impact: "个人调查，处理结果尚未确认",
          service: "个人调查",
          environment: payload.environment,
          version: payload.version,
          severity: "P3",
          ownerId: actor,
          occurredAt: payload.timeStart,
        },
        db,
      );
      await db.query(
        "INSERT INTO personal_draft_requests(actor_id,request_key,request_hash,question,incident_id) VALUES($1,$2,$3,$4,$5)",
        [actor, input.requestKey, hash, payload.question, incidentId],
      );
      return incidentId;
    });
  }

  async history(actor: string, projectId: string) {
    await access(this.pool, actor, projectId);
    return (
      await this.pool.query(
        `SELECT i.*,u.display_name AS owner_name,r.id AS investigation_id,r.status AS investigation_status,(d.incident_id IS NOT NULL AND r.id IS NULL) AS is_draft,COALESCE(r.question,d.question,i.title) AS question
      FROM incidents i JOIN team_users u ON u.id=i.owner_id
      LEFT JOIN personal_draft_requests d ON d.incident_id=i.id
      LEFT JOIN LATERAL (SELECT v.id,v.status,v.question FROM incident_investigations b JOIN investigations v ON v.id=b.investigation_id WHERE b.incident_id=i.id ORDER BY b.created_at DESC,v.id LIMIT 1) r ON true
      WHERE i.project_id=$1 ORDER BY i.updated_at DESC,i.id LIMIT 100`,
        [projectId],
      )
    ).rows;
  }
}
