import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { transaction, type Database } from "./db.js";
import { TeamError, text, uuid } from "./errors.js";
export type Role = "admin" | "member" | "viewer";
export async function access(
  db: Database,
  actor: string,
  project: string,
  write = false,
): Promise<Role> {
  const row = (
    await db.query(
      "SELECT m.role FROM team_members m JOIN team_users u ON u.id=m.user_id WHERE m.project_id=$1 AND m.user_id=$2 AND NOT u.disabled",
      [uuid(project), uuid(actor)],
    )
  ).rows[0];
  if (!row || (write && row.role === "viewer"))
    throw new TeamError("FORBIDDEN", "无权访问或修改此项目");
  return row.role;
}
export async function administrator(db: Database, actor: string, lock = false) {
  if (
    !(
      await db.query(
        "SELECT id FROM team_users WHERE id=$1 AND is_admin AND NOT disabled" +
          (lock ? " FOR UPDATE" : ""),
        [uuid(actor)],
      )
    ).rowCount
  )
    throw new TeamError("FORBIDDEN", "仅团队管理员可执行");
}
export async function assignee(db: Database, project: string, actor: string) {
  if (
    !(
      await db.query(
        "SELECT m.user_id FROM team_members m JOIN team_users u ON u.id=m.user_id WHERE project_id=$1 AND user_id=$2 AND role<>'viewer' AND NOT u.disabled",
        [project, uuid(actor)],
      )
    ).rowCount
  )
    throw new TeamError("INVALID_INPUT", "负责人必须是项目处理成员");
}
export class TeamDirectory {
  constructor(private pool: Pool) {}
  async createProject(
    actor: string,
    name: unknown,
    transactionDb?: PoolClient,
  ) {
    const create = async (db: Database) => {
      await administrator(db, actor);
      const id = randomUUID();
      await db.query("INSERT INTO team_projects(id,name) VALUES($1,$2)", [
        id,
        text(name, "项目名称", 120),
      ]);
      await db.query("INSERT INTO team_members VALUES($1,$2,'admin')", [
        id,
        actor,
      ]);
      return id;
    };
    return transactionDb
      ? create(transactionDb)
      : transaction(this.pool, create);
  }
  async list(actor: string) {
    return (
      await this.pool.query(
        `SELECT p.*,m.role,s.id AS "repositorySourceId",
          EXISTS(SELECT 1 FROM personal_workspaces w WHERE w.project_id=p.id) AS "isPersonalDefault"
          FROM team_projects p JOIN team_members m ON m.project_id=p.id JOIN team_users u ON u.id=m.user_id
          LEFT JOIN personal_project_requests r ON r.project_id=p.id
          LEFT JOIN data_sources s ON s.id=r.repository_source_id AND s.config->>'kind'='repository'
          WHERE m.user_id=$1 AND NOT u.disabled ORDER BY p.created_at,p.id`,
        [actor],
      )
    ).rows.map(({ repositorySourceId, isPersonalDefault, ...project }) => ({
      ...project,
      ...(repositorySourceId ? { repositorySourceId } : {}),
      ...(isPersonalDefault ? { isPersonalDefault } : {}),
    }));
  }
  async members(actor: string, project: string) {
    await access(this.pool, actor, project);
    return (
      await this.pool.query(
        "SELECT u.id,u.display_name,m.role FROM team_members m JOIN team_users u ON u.id=m.user_id WHERE project_id=$1 AND NOT u.disabled ORDER BY u.display_name",
        [project],
      )
    ).rows;
  }
  async setMember(actor: string, project: string, user: string, role: Role) {
    return transaction(this.pool, async (db) => {
      if ((await access(db, actor, project, true)) !== "admin")
        throw new TeamError("FORBIDDEN", "仅项目管理员可分配成员");
      if (!["admin", "member", "viewer"].includes(role))
        throw new TeamError("INVALID_INPUT", "角色不合法");
      if (actor === user && role !== "admin")
        throw new TeamError("INVALID_INPUT", "不能降级自身管理员权限");
      await db.query(
        "INSERT INTO team_members VALUES($1,$2,$3) ON CONFLICT(project_id,user_id) DO UPDATE SET role=EXCLUDED.role",
        [project, uuid(user), role],
      );
    });
  }
}
