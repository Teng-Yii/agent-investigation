import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { Scope } from "../investigation/types.js";
import { BASIS_SNAPSHOT_LABEL } from "../materials/basis-label.js";
import { MaterialStore, redact } from "../materials/store.js";
import { access } from "../team/access.js";
import { transaction } from "../team/db.js";
import { TeamError, text, uuid } from "../team/errors.js";
import { activity, changed, incident, revision } from "../team/incidents.js";

export interface BasisRef {
  id: string;
  revision: number;
}

export interface BasisRecord extends BasisRef {
  projectId: string;
  environment: string;
  name: string;
  content: string;
  kind: "context" | "procedure";
  enabled: boolean;
}

type BasisInput = Pick<BasisRecord, "name" | "content" | "kind" | "enabled"> &
  Partial<BasisRef>;

const currentBasis = `SELECT b.id,b.revision,b.project_id AS "projectId",b.environment,v.name,v.content,v.kind,v.enabled
 FROM personal_basis b JOIN personal_basis_versions v ON v.basis_id=b.id AND v.revision=b.revision`;

export class PersonalResources {
  constructor(private readonly pool: Pool) {}

  async list(
    actor: string,
    project: string,
    environment: string,
  ): Promise<BasisRecord[]> {
    await access(this.pool, actor, project);
    return (
      await this.pool.query<BasisRecord>(
        `${currentBasis} WHERE b.project_id=$1 AND b.environment=$2 ORDER BY v.name,b.id`,
        [project, redact(text(environment, "环境", 120))],
      )
    ).rows;
  }

  async save(
    actor: string,
    project: string,
    environment: string,
    input: BasisInput,
  ): Promise<BasisRecord> {
    const scope = redact(text(environment, "环境", 120));
    const name = redact(text(input?.name, "依据名称", 120));
    const content = redact(text(input?.content, "依据内容", 20000));
    if (
      !["context", "procedure"].includes(input.kind) ||
      typeof input.enabled !== "boolean" ||
      [scope, name, content].some((value) => value.includes("\u0000")) ||
      /[\r\n\u2028\u2029]/.test(name) ||
      (input.id === undefined && input.revision !== undefined)
    )
      throw new TeamError("INVALID_INPUT", "预置依据不合法");
    return transaction(this.pool, async (db) => {
      await access(db, actor, project, true);
      const id = input.id === undefined ? randomUUID() : uuid(input.id);
      const entry =
        input.id === undefined
          ? await db.query<BasisRef & { projectId: string }>(
              'INSERT INTO personal_basis(id,project_id,environment,revision) VALUES($1,$2,$3,1) RETURNING id,revision,project_id AS "projectId"',
              [id, project, scope],
            )
          : await db.query<BasisRef & { projectId: string }>(
              'UPDATE personal_basis SET revision=revision+1 WHERE id=$1 AND project_id=$2 AND environment=$3 AND revision=$4 RETURNING id,revision,project_id AS "projectId"',
              [id, project, scope, basisRevision(input.revision)],
            );
      const head = entry.rows[0];
      if (!head)
        throw new TeamError("CONFLICT", "依据不可编辑或版本已变化，请刷新");
      await db.query(
        "INSERT INTO personal_basis_versions(basis_id,revision,name,content,kind,enabled,saved_by) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [id, head.revision, name, content, input.kind, input.enabled, actor],
      );
      return {
        ...head,
        environment: scope,
        name,
        content,
        kind: input.kind,
        enabled: input.enabled,
      };
    });
  }

  async attach(
    actor: string,
    incidentId: string,
    refs: readonly BasisRef[],
  ): Promise<string[]> {
    if (!Array.isArray(refs) || refs.length > 20)
      throw new TeamError("INVALID_INPUT", "每次最多选择 20 条依据");
    const selection = refs.map((ref) => ({
      id: uuid(ref?.id).toLowerCase(),
      revision: basisRevision(ref?.revision),
    }));
    if (new Set(selection.map(({ id }) => id)).size !== selection.length)
      throw new TeamError("INVALID_INPUT", "不能重复选择同一条依据");
    return transaction(this.pool, async (db) => {
      // Serialize attachment retries for this incident, including retries after an edit.
      const target = await incident(db, actor, incidentId, true);
      if (target.status === "closed")
        throw new TeamError("INVALID_STATE", "请先重新打开调查");
      const store = new MaterialStore(db);
      const time = target.occurred_at.toISOString();
      const materialIds: string[] = [];
      let attached = false;
      for (const ref of selection) {
        const snapshot = (
          await db.query<{
            material_id: string;
            deleted: boolean;
            scope: Scope;
          }>(
            `SELECT s.material_id,m.deleted,m.scope FROM incident_basis_snapshots s
             JOIN materials m ON m.id=s.material_id
             WHERE s.incident_id=$1 AND s.basis_id=$2 AND s.basis_revision=$3`,
            [incidentId, ref.id, ref.revision],
          )
        ).rows[0];
        if (snapshot) {
          if (
            snapshot.scope.project !== target.project_id ||
            snapshot.scope.environment !== target.environment
          )
            throw new TeamError("FORBIDDEN", "依据不属于当前项目或环境");
          if (
            snapshot.scope.version !== target.version ||
            snapshot.scope.timeStart !== time
          )
            throw new TeamError(
              "CONFLICT",
              "依据快照属于更正前的范围，请新建调查",
            );
          if (snapshot.deleted)
            throw new TeamError("INVALID_STATE", "此依据快照已撤回");
          materialIds.push(snapshot.material_id);
          continue;
        }
        const basis = (
          await db.query<BasisRecord>(
            `${currentBasis}
             WHERE b.id=$1 AND b.project_id=$2 AND b.environment=$3`,
            [ref.id, target.project_id, target.environment],
          )
        ).rows[0];
        if (!basis)
          throw new TeamError("FORBIDDEN", "依据不属于当前项目或环境");
        revision(basis, ref.revision);
        if (!basis.enabled)
          throw new TeamError("INVALID_STATE", "此依据已停用");

        const label = BASIS_SNAPSHOT_LABEL;
        const description = basis.kind === "procedure" ? "流程" : "背景";
        const content = [
          `${label} · ${description} · ${basis.name} · 版本 ${basis.revision}`,
          ...basis.content
            .split(/\r\n|[\r\n\u2028\u2029]/)
            .map((line) => `[${label}] ${line}`),
        ].join("\n");
        const { id } = await store.save(
          `${label} · ${basis.name.replace(/[\\/]/g, "／")}`,
          content,
          {
            project: target.project_id,
            environment: target.environment,
            version: target.version,
            timeStart: time,
            timeEnd: time,
            revision: 1,
          },
          "document",
        );
        await db.query(
          "INSERT INTO incident_materials(incident_id,material_id,uploaded_by,source) VALUES($1,$2,$3,$4)",
          [incidentId, id, actor, `${label} · ${basis.id}@${basis.revision}`],
        );
        await db.query(
          "INSERT INTO incident_basis_snapshots(incident_id,basis_id,basis_revision,material_id) VALUES($1,$2,$3,$4)",
          [incidentId, basis.id, basis.revision, id],
        );
        await activity(db, actor, incidentId, "basis.attached", {
          ...ref,
          materialId: id,
        });
        materialIds.push(id);
        attached = true;
      }
      if (attached) await changed(db, incidentId);
      return materialIds;
    });
  }
}

function basisRevision(value: number | undefined): number {
  if (
    value === undefined ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 2147483647
  )
    throw new TeamError("INVALID_INPUT", "依据版本不合法");
  return value;
}
