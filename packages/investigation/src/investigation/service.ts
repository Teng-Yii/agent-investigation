import { executionFailure } from "../report/issues.js";
import { publishInvestigationReport } from "./publication.js";
import { normalizeScope } from "./scope.js";
import { reviewMaterialClaims } from "../report/quality.js";
import { MemoryDependencies } from "../memory/dependencies.js";
import type { Pool, PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import type {
  Scope,
  InvestigationRunner,
  InvestigationResult,
  Report,
  InvestigationInput,
} from "./types.js";
import { MaterialStore, redact } from "../materials/store.js";
import type { Money } from "../budget/types.js";
import { billingForInvestigation } from "../budget/report.js";
import { BudgetLedger } from "../budget/ledger.js";
import {
  validateReport,
  scopeReady,
  compatibleMaterial,
} from "../report/validate.js";
import { partialReport } from "../report/render.js";
type Row = {
  id: string;
  scope: Scope;
  material_ids: string[];
  source_ids?: string[];
  allow_empty_materials?: boolean;
  status: string;
  report: Report | null;
  question: string;
  invalid_source: boolean;
  currency: string;
  error?: string | null;
};
export class InvestigationService {
  constructor(
    private readonly pool: Pool,
    private readonly materials: MaterialStore,
    private readonly runner: InvestigationRunner,
  ) {}
  async createInvestigation(
    scope: Scope,
    materialIds: string[],
    budget: Money,
    question = "排查这些材料中的研发故障",
    options: { experimentId?: string; timeBudgetMs?: number } = {},
    client?: PoolClient,
  ): Promise<string> {
    scope = normalizeScope(scope);
    if (
      options.timeBudgetMs !== undefined &&
      (!Number.isSafeInteger(options.timeBudgetMs) ||
        options.timeBudgetMs <= 0 ||
        options.timeBudgetMs > 3600000)
    )
      throw Error("Invalid time budget");
    if (
      typeof question !== "string" ||
      !question.trim() ||
      question.length > 8000
    )
      throw new Error("Invalid investigation question");
    if (typeof budget.units !== "bigint" || budget.units < 0n)
      throw new Error("Invalid nonnegative budget");
    if (
      materialIds.length > 20 ||
      new Set(materialIds).size !== materialIds.length
    )
      throw new Error("Invalid material selection");
    const materialStore = client ? new MaterialStore(client) : this.materials;
    for (const id of materialIds) await materialStore.get(id);
    const id = randomUUID(),
      db = client ?? (await this.pool.connect());
    try {
      if (!client) await db.query("BEGIN");
      if (options.experimentId) {
        const parent = (
          await db.query(
            "SELECT * FROM budget_accounts WHERE id=$1 FOR UPDATE",
            [options.experimentId],
          )
        ).rows[0];
        if (
          !parent ||
          parent.closed ||
          parent.frozen ||
          parent.parent_id ||
          parent.currency !== budget.currency ||
          parent.unit_scale !== 6
        )
          throw Error("Invalid experiment account");
      }
      await db.query(
        "INSERT INTO budget_accounts(id,currency,unit_scale,limit_units,closing_units,parent_id) VALUES($1,$2,6,$3,$4,$5)",
        [
          id,
          budget.currency,
          budget.units.toString(),
          (budget.units / 10n).toString(),
          options.experimentId ?? null,
        ],
      );
      await db.query(
        "INSERT INTO investigations(id,scope,material_ids,question,time_budget_ms) VALUES($1,$2::jsonb,$3::uuid[],$4,$5)",
        [
          id,
          JSON.stringify(scope),
          materialIds,
          redact(question),
          options.timeBudgetMs ?? 300000,
        ],
      );
      if (!client) await db.query("COMMIT");
    } catch (error) {
      if (!client) await db.query("ROLLBACK");
      throw error;
    } finally {
      if (!client) db.release();
    }
    return id;
  }
  async get(id: string): Promise<InvestigationResult> {
    const row = await this.row(id);
    const billing = await billingForInvestigation(
      this.pool,
      id,
      row.currency,
      row.scope.revision,
    );
    const withdrawn =
      (row.invalid_source ||
        (await new MemoryDependencies(this.pool).invalid(id))) &&
      row.status !== "cancelled";
    return {
      id,
      scope: row.scope,
      assessment: {
        execution: ["running", "queued"].includes(row.status)
          ? "running"
          : row.report?.failures?.length
            ? "stopped"
            : ["completed", "partial"].includes(row.status) && !withdrawn
              ? "finished"
              : "stopped",
        evidence: withdrawn
          ? "unreviewed"
          : row.report?.missing?.length || row.report?.conflicts?.length
            ? "needs-evidence"
            : row.report?.inquiry?.state === "reviewed"
              ? "model-reviewed"
              : "unreviewed",
      },
      status: withdrawn ? "waiting_user" : row.status,
      report: withdrawn
        ? partialReport("来源已撤回，当前报告不再可引用")
        : (row.report ??
          partialReport(
            row.error === "Consumed memory withdrawn or changed"
              ? "已引用的历史经验已撤回或变更，请重新核实"
              : "调查尚未完成",
          )),
      billing,
      cost: {
        currency: billing.currency,
        settled: billing.total.settled,
        reserved: billing.total.reserved,
        unknown: billing.total.unknown,
      },
    };
  }
  private async row(id: string): Promise<Row> {
    const { rows } = await this.pool.query<Row>(
      "SELECT i.*,b.currency,COALESCE((SELECT w.personal_entry FROM workbench_settings w WHERE w.investigation_id=i.id),false) AS allow_empty_materials,ARRAY(SELECT source_id FROM investigation_sources WHERE investigation_id=i.id) AS source_ids,EXISTS(SELECT 1 FROM unnest(i.material_ids) ids(id) LEFT JOIN materials m ON m.id=ids.id WHERE m.id IS NULL OR m.deleted) AS invalid_source FROM investigations i JOIN budget_accounts b ON b.id=i.id WHERE i.id=$1",
      [id],
    );
    if (!rows[0]) throw new Error("Unknown investigation");
    return rows[0];
  }
  private async finish(
    id: string,
    revision: number,
    runId: string,
    status: string,
    report: Report,
    error: string | null = null,
  ): Promise<InvestigationResult> {
    await publishInvestigationReport(this.pool, {
      id,
      revision,
      runId,
      status,
      report,
      error,
    });
    return this.get(id);
  }

  async run(id: string, runId = randomUUID()): Promise<InvestigationResult> {
    const row = await this.row(id);
    if (row.status !== "queued") return this.get(id);
    const claimed = await this.pool.query(
      "UPDATE investigations SET status='running',run_id=$2::uuid,deadline_at=COALESCE(deadline_at,now()+time_budget_ms*interval '1 millisecond') WHERE id=$1 AND status='queued' AND (scope->>'revision')::integer=$3 RETURNING deadline_at",
      [id, runId, row.scope.revision],
    );
    if (!claimed.rowCount) return this.get(id);
    try {
      if (
        !scopeReady(row.scope) ||
        (row.material_ids.length === 0 &&
          !row.source_ids?.length &&
          !row.allow_empty_materials)
      )
        return this.finish(
          id,
          row.scope.revision,
          runId,
          "waiting_user",
          partialReport("请补充环境、版本、时间窗口与调查材料"),
        );
      const items = await Promise.all(
        row.material_ids.map((id) => this.materials.get(id)),
      );
      if (items.some((m) => !compatibleMaterial(m, row.scope)))
        return this.finish(
          id,
          row.scope.revision,
          runId,
          "waiting_user",
          partialReport("所选材料的环境、版本或时间窗口不匹配"),
        );
      if (
        (await new BudgetLedger(this.pool).balanceForInvestigation(id))
          .available.units <= 0n
      )
        return this.finish(
          id,
          row.scope.revision,
          runId,
          "partial",
          partialReport("预算不足，尚未调用模型"),
        );
      const notes = (
        await this.pool.query(
          "SELECT event_id AS id,text FROM investigation_notes WHERE investigation_id=$1 ORDER BY seq",
          [id],
        )
      ).rows;
      const input: InvestigationInput = {
        id,
        runId,
        deadlineAt: claimed.rows[0].deadline_at.getTime(),
        scope: row.scope,
        question: row.question,
        sourceIds: row.source_ids ?? [],
        notes,
        materials: items.map((m) => ({
          id: m.id,
          name: m.name,
          kind: m.kind,
          ref: {
            materialId: m.id,
            revision: m.revision,
            hash: m.hash,
            startLine: 1,
            endLine: Math.min(200, m.content.split("\n").length),
          },
          preview: m.content.slice(0, 1000),
          lineCount: m.content.split("\n").length,
          previewTruncated: m.content.length > 1000,
        })),
      };
      let report = await this.runner(input);
      let allowedIds = row.material_ids;
      if (row.source_ids?.length) {
        const current = (
          await this.pool.query(
            "SELECT material_ids FROM investigations WHERE id=$1 AND run_id=$2 AND status='running' AND (scope->>'revision')::int=$3",
            [id, runId, row.scope.revision],
          )
        ).rows[0];
        if (!current) return this.get(id);
        allowedIds = current.material_ids;
      }
      const check = await validateReport(
        report,
        row.scope,
        this.materials,
        allowedIds,
      );
      if (!check.valid)
        return this.finish(
          id,
          row.scope.revision,
          runId,
          "failed",
          partialReport("模型输出未通过引用与范围校验"),
          check.errors.join("; "),
        );
      report = await reviewMaterialClaims(report, (ref) =>
        this.materials.readEvidence(ref),
      );
      const finalCheck = await validateReport(
        report,
        row.scope,
        this.materials,
        allowedIds,
      );
      if (!finalCheck.valid)
        throw Error(
          "Post-processing report invalid: " + finalCheck.errors.join("; "),
        );
      return this.finish(
        id,
        row.scope.revision,
        runId,
        (await new BudgetLedger(this.pool).balanceForInvestigation(id))
          .blockedByUnknown
          ? "paused_budget"
          : report.missing.length || report.conflicts.length
            ? "partial"
            : "completed",
        report,
      );
    } catch (error) {
      const detail = redact(
        error instanceof Error ? error.message : "Investigation failed",
      ).slice(0, 1000);
      return this.finish(
        id,
        row.scope.revision,
        runId,
        (await new BudgetLedger(this.pool).balanceForInvestigation(id))
          .blockedByUnknown ||
          /budget|unknown charges|call limit|reconciliation|authorization expired/i.test(
            detail,
          )
          ? "paused_budget"
          : "failed",
        {
          ...partialReport("调查未完成；请检查材料或预算状态"),
          failures: [executionFailure(error, "coordinator")],
        },
        detail,
      );
    }
  }
}
