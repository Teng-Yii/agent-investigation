import type { Pool } from "pg";
import type { Report, Scope } from "../investigation/types.js";
import { MemoryDependencies } from "../memory/dependencies.js";
import { ExperienceStore } from "../memory/experience.js";
import { MemoryIndexWorker } from "../memory/index-worker.js";
import { confirmedSummary } from "../memory/knowledge.js";
import { eligibleSql } from "../memory/search.js";
import {
  ExperienceConflict,
  parseExperienceView,
  reportHash,
  type ExperienceView,
} from "../memory/version.js";
import { redact } from "../materials/store.js";
import { access } from "../team/access.js";
import { TeamError, text, uuid } from "../team/errors.js";

export interface PersonalMemoryRecord {
  id: string;
  revision: number;
  investigationId: string;
  reportRevision: number;
  summary: string;
  outcome: string | null;
  status: "draft" | "confirmed" | "retracted";
  usable: boolean;
  historical: true;
}

type MemoryRow = Omit<PersonalMemoryRecord, "historical" | "usable"> & {
  scope: Scope;
  usable: boolean | null;
  pendingRefresh: boolean;
};

const incidentJoin = `JOIN incident_investigations link ON link.investigation_id=origin.id
 JOIN incidents i ON i.id=link.incident_id`;
// The incident can be corrected; historical memory stays in the report's frozen scope.
const originProject = `(origin.scope->>'project')=i.project_id::text`;
const scopedMemory = `SELECT e.id,e.revision,e.investigation_id AS "investigationId",
 e.report_revision AS "reportRevision",e.status,e.summary,e.outcome,e.scope,(${eligibleSql}) AS usable,
 (e.status<>'draft' AND EXISTS(SELECT 1 FROM memory_pending p WHERE p.experience_id=e.id AND p.next_attempt_at<=now())) AS "pendingRefresh"
 FROM memory_experiences e JOIN investigations origin ON origin.id=e.investigation_id ${incidentJoin}
 WHERE ${originProject} AND (e.scope->>'project')=i.project_id::text`;

export class PersonalMemory {
  private readonly store: ExperienceStore;
  constructor(
    private readonly pool: Pool,
    private readonly cancelRuntime: (
      id: string,
    ) => Promise<void> = async () => {},
  ) {
    this.store = new ExperienceStore(pool);
  }

  async list(
    actor: string,
    project: string,
    environment: string,
  ): Promise<PersonalMemoryRecord[]> {
    await access(this.pool, actor, project);
    const rows = (
      await this.pool.query<MemoryRow>(
        `${scopedMemory} AND i.project_id=$1 AND (e.scope->>'environment')=$2
         ORDER BY e.confirmed_at DESC NULLS LAST,e.id LIMIT 100`,
        [project, note(environment, "环境", 120)],
      )
    ).rows;
    for (const row of rows)
      if (row.pendingRefresh) await this.refreshIndex(row.id);
    return rows.map(memoryRecord);
  }

  async prepare(
    actor: string,
    investigationId: string,
  ): Promise<{ record: PersonalMemoryRecord; view: ExperienceView }> {
    const origin = await this.authorizedOrigin(actor, investigationId);
    if (!origin.report || !["partial", "completed"].includes(origin.status))
      throw new TeamError("INVALID_STATE", "需要已通过校验的调查报告");
    const view: ExperienceView = {
      investigationId,
      scopeRevision: origin.scope.revision,
      reportHash: reportHash(origin.report),
      experienceId: origin.experience_id,
      experienceRevision: origin.experience_revision,
    };
    const id = await storeOperation(() =>
      this.store.draftExperience(investigationId, view),
    );
    const row = (
      await this.pool.query<MemoryRow>(`${scopedMemory} AND e.id=$1`, [id])
    ).rows[0];
    if (!row) throw new TeamError("CONFLICT", new ExperienceConflict().message);
    return {
      record: memoryRecord(row),
      view: { ...view, experienceId: row.id, experienceRevision: row.revision },
    };
  }

  async confirm(
    actor: string,
    investigationId: string,
    value: unknown,
    verifiedOutcome: unknown,
  ): Promise<void> {
    const origin = await this.authorizedOrigin(actor, investigationId);
    const view = await storeOperation(async () =>
      parseExperienceView(investigationId, value),
    );
    if (
      !value ||
      (value as Partial<ExperienceView>).investigationId !== investigationId ||
      origin.experience_status !== "draft" ||
      !view.experienceId ||
      view.experienceId !== origin.experience_id ||
      view.experienceRevision !== origin.experience_revision
    )
      throw new TeamError("CONFLICT", new ExperienceConflict().message);
    const id = view.experienceId;
    await storeOperation(() =>
      this.store.confirmExperience(
        id,
        view.experienceRevision!,
        { actor, verifiedOutcome: note(verifiedOutcome, "核实结果", 8000) },
        view,
      ),
    );
    await this.refreshIndex(id);
  }

  async retract(
    actor: string,
    project: string,
    environment: string,
    id: string,
    revision: number,
    reason: unknown,
  ): Promise<void> {
    await access(this.pool, actor, project, true);
    const row = (
      await this.pool.query<MemoryRow>(
        `${scopedMemory} AND i.project_id=$1 AND (e.scope->>'environment')=$2 AND e.id=$3`,
        [project, note(environment, "环境", 120), uuid(id)],
      )
    ).rows[0];
    if (!row) throw new TeamError("NOT_FOUND", "此范围内没有该条经验");
    if (row.status !== "confirmed" || row.revision !== revision)
      throw new TeamError("CONFLICT", new ExperienceConflict().message);
    // An earlier confirmed revision can still be withdrawn after its origin continues.
    await storeOperation(() =>
      this.store.retractExperience(
        id,
        revision,
        note(reason, "撤回原因", 2000),
      ),
    );
    await new MemoryDependencies(this.pool).invalidateConsumers(
      this.cancelRuntime,
    );
    await this.refreshIndex(id);
  }

  private async refreshIndex(id: string) {
    // The committed memory revision left a durable pending entry. A scoped
    // refresh can retry it even if indexing was unavailable during confirmation.
    await new MemoryIndexWorker(this.pool).process(id).catch(() => {});
  }

  private async authorizedOrigin(actor: string, investigationId: string) {
    const row = (
      await this.pool.query<{
        project_id: string;
        status: string;
        scope: Scope;
        report: Report | null;
        experience_id: string | null;
        experience_revision: number | null;
        experience_status: string | null;
      }>(
        `SELECT i.project_id,origin.status,origin.scope,origin.report,e.id AS experience_id,
          e.revision AS experience_revision,e.status AS experience_status
         FROM investigations origin ${incidentJoin}
         LEFT JOIN memory_experiences e ON e.investigation_id=origin.id
           AND e.report_revision=(origin.scope->>'revision')::integer
         WHERE origin.id=$1 AND ${originProject}`,
        [uuid(investigationId)],
      )
    ).rows[0];
    if (!row) throw new TeamError("NOT_FOUND", "调查不存在");
    await access(this.pool, actor, row.project_id, true);
    return row;
  }
}

function memoryRecord({
  scope,
  usable,
  pendingRefresh: _pendingRefresh,
  ...row
}: MemoryRow): PersonalMemoryRecord {
  return {
    ...row,
    summary:
      row.status === "confirmed"
        ? confirmedSummary(scope, row.outcome ?? "")
        : redact(row.summary),
    usable: usable === true,
    historical: true,
  };
}

function note(value: unknown, label: string, max: number) {
  const safe = redact(text(value, label, max));
  if (safe.includes("\u0000"))
    throw new TeamError("INVALID_INPUT", `${label}包含控制字符`);
  return safe;
}

async function storeOperation<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ExperienceConflict)
      throw new TeamError("CONFLICT", error.message);
    if (
      error instanceof Error &&
      [
        "A validated report is required",
        "No evidence for experience",
        "Report evidence is no longer valid",
        "Source scope changed",
        "Source evidence unavailable",
        "Consumed memory is invalid",
      ].includes(error.message)
    )
      throw new TeamError(
        "INVALID_STATE",
        "报告证据不足或已失效，不能保存为经验",
      );
    throw error;
  }
}
