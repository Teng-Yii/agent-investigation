import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { transaction } from "../db/transaction.js";
import { redact } from "../materials/redaction.js";
import { MemoryDependencies } from "../memory/dependencies.js";
import { access } from "../team/access.js";
import { TeamError, text, uuid } from "../team/errors.js";
import { globalSourceValid, promotionOrigin } from "./global-memory-sql.js";

export interface GlobalMethod {
  id: string;
  revision: number;
  title: string;
  content: string;
  enabled: boolean;
  state: "active" | "disabled" | "needs_review";
  origin: "manual" | "project";
  updatedAt: Date;
}

const selection = `SELECT g.id,g.revision,g.title,g.content,g.enabled,g.updated_at AS "updatedAt",
 CASE WHEN g.source_experience_id IS NULL THEN 'manual' ELSE 'project' END AS origin,
 CASE WHEN NOT ${globalSourceValid} THEN 'needs_review'
 WHEN g.enabled THEN 'active' ELSE 'disabled' END AS state
 FROM personal_global_memory g JOIN team_users owner ON owner.id=g.owner_id
 WHERE g.owner_id=$1 AND NOT owner.disabled`;

export class GlobalMemory {
  constructor(
    private readonly pool: Pool,
    private readonly cancel: (id: string) => Promise<void>,
  ) {}

  async list(actor: string) {
    return (
      await this.pool.query<GlobalMethod>(
        selection + " ORDER BY g.updated_at DESC,g.id",
        [uuid(actor)],
      )
    ).rows;
  }

  async save(actor: string, input: Record<string, unknown>) {
    const title = redact(text(input.title, "方法名称", 120));
    const content = redact(text(input.content, "方法内容", 4000));
    if (
      typeof input.enabled !== "boolean" ||
      title.includes("\u0000") ||
      content.includes("\u0000") ||
      /[\r\n\u2028\u2029]/.test(title) ||
      (input.id === undefined
        ? input.revision !== undefined
        : input.source !== undefined || input.requestKey !== undefined)
    )
      throw new TeamError("INVALID_INPUT", "请核对方法内容和版本");
    const suppliedId = input.id === undefined ? input.requestKey : input.id;
    const id = suppliedId === undefined ? randomUUID() : uuid(suppliedId);
    const saved = await transaction(this.pool, async (db) => {
      if (
        !(
          await db.query(
            "SELECT 1 FROM team_users WHERE id=$1 AND NOT disabled FOR SHARE",
            [uuid(actor)],
          )
        ).rowCount
      )
        throw new TeamError("FORBIDDEN", "账号不可用");
      if (input.id !== undefined) {
        const updated = await db.query(
          `UPDATE personal_global_memory SET title=$3,content=$4,enabled=$5,
          revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2 AND revision=$6`,
          [
            actor,
            id,
            title,
            content,
            input.enabled,
            positiveVersion(input.revision),
          ],
        );
        if (!updated.rowCount)
          throw new TeamError("CONFLICT", "方法不可编辑或版本已变化，请刷新");
      } else {
        let sourceId: string | null = null,
          version: number | null = null;
        if (input.source !== undefined) {
          if (
            !input.source ||
            typeof input.source !== "object" ||
            Array.isArray(input.source)
          )
            throw new TeamError("INVALID_INPUT", "项目经验来源不合法");
          const source = input.source as Record<string, unknown>;
          sourceId = uuid(source.experienceId);
          version = positiveVersion(source.revision);
          const project = uuid(source.projectId);
          await access(db, actor, project, true);
          const found = await db.query(
            `SELECT 1 ${promotionOrigin} AND member.user_id=$1 AND item.project_id=$2
            AND e.scope->>'environment'=$3 AND e.id=$4 AND e.revision=$5 FOR SHARE OF e,member`,
            [
              actor,
              project,
              text(source.environment, "环境", 120),
              sourceId,
              version,
            ],
          );
          if (!found.rowCount)
            throw new TeamError(
              "CONFLICT",
              "项目经验已变化或不可用，请刷新核对",
            );
        }
        const values = [
          id,
          actor,
          title,
          content,
          input.enabled,
          sourceId,
          version,
        ];
        const inserted = await db.query(
          `INSERT INTO personal_global_memory(id,owner_id,title,content,enabled,source_experience_id,source_revision)
           VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO NOTHING`,
          values,
        );
        if (!inserted.rowCount) {
          const matches = await db.query(
            `SELECT id FROM personal_global_memory WHERE id=$1 AND owner_id=$2 AND revision=1
             AND title=$3 AND content=$4 AND enabled=$5 AND source_experience_id IS NOT DISTINCT FROM $6
             AND source_revision IS NOT DISTINCT FROM $7 FOR SHARE`,
            values,
          );
          if (!matches.rowCount)
            throw new TeamError(
              "CONFLICT",
              "创建标识已用于其他方法或版本，请刷新核对",
            );
        }
      }
      return (
        await db.query<GlobalMethod>(selection + " AND g.id=$2", [actor, id])
      ).rows[0];
    });
    if (input.id !== undefined)
      await new MemoryDependencies(this.pool).invalidateConsumers(this.cancel);
    return saved;
  }
}

function positiveVersion(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new TeamError("INVALID_INPUT", "请选择有效版本");
  return value;
}
