import { executionFailure, ReportValidationError } from "../report/issues.js";
import { reviewTargets, attachInquiry } from "../report/inquiry.js";
import { mergeWorkerReports } from "../report/quality.js";
import { OUTPUT_CONTRACT } from "../report/presentation.js";
import type { Pool } from "pg";
import {
  materialFingerprint,
  matchesMaterials,
  missingRoles,
  roleMaterials,
  validateTaskReport,
} from "./report-contract.js";
import type {
  InvestigationInput,
  InvestigationRunner,
  Report,
} from "../investigation/types.js";
import { MaterialStore } from "../materials/store.js";
import { BudgetLedger } from "../budget/ledger.js";
import type { TaskBoard } from "./board.js";
import type { Artifact } from "./types.js";
/** Renew task leases well inside TASK_LEASE_MS. */
const HEARTBEAT_MS = 30_000;
const refs = (r: Report) =>
  [...r.facts, ...r.hypotheses].flatMap((c) => c.evidence);
export class CooperativeRunner {
  constructor(
    private readonly pool: Pool,
    private readonly board: TaskBoard,
    private readonly runner: InvestigationRunner,
    private readonly cancelTask: (id: string) => Promise<void> = async () => {},
    private readonly parallelism: 1 | 2 = 2,
    private readonly requireChinese = false,
  ) {}
  async run(input: InvestigationInput): Promise<Report> {
    const code = roleMaterials(input.materials, "code"),
      logs = roleMaterials(input.materials, "log");
    if (!code.length || !logs.length) return this.runner(input);
    const store = new MaterialStore(this.pool);
    const work = async (
      role: "code" | "log",
      materials: InvestigationInput["materials"],
    ): Promise<Report> => {
      const fingerprint = materialFingerprint(materials);
      const completed = (await this.board.list(input.id)).filter(
        (t) =>
          t.role === role &&
          t.status === "succeeded" &&
          t.scope_revision === input.scope.revision,
      );
      for (const old of completed) {
        if (!matchesMaterials(old.request_key, materials)) {
          await this.pool.query(
            "UPDATE task_artifacts SET valid=false WHERE task_id=$1",
            [old.id],
          );
          continue;
        }
        const saved = (
          await this.pool.query<{ payload: Artifact }>(
            "SELECT payload FROM task_artifacts WHERE task_id=$1 AND valid AND scope_revision=$2",
            [old.id, input.scope.revision],
          )
        ).rows[0]?.payload.report;
        if (
          saved &&
          (
            await validateTaskReport(
              saved,
              input.scope,
              store,
              materials.map((m) => m.id),
              this.requireChinese ? "zh-CN-v1" : "demo-legacy",
            )
          ).valid
        )
          return saved;
      }
      const id = await this.board.enqueueTask({
        investigationId: input.id,
        role,
        scopeRevision: input.scope.revision,
        dependsOn: [],
        key: `${role}:${input.scope.revision}:${this.requireChinese ? OUTPUT_CONTRACT + ":" : ""}${fingerprint}`,
        scopeDependencies: role === "code" ? ["project", "version"] : undefined,
      });
      const lease = await this.board.claimTask(id, role);
      const timer = setInterval(() => {
        void this.board
          .heartbeat(lease)
          .then((ok) => {
            if (!ok) return this.cancelTask(id);
          })
          .catch(() => this.cancelTask(id));
      }, HEARTBEAT_MS);
      timer.unref();
      try {
        const report = await this.runner({
          ...input,
          materials,
          taskId: id,
          attemptId: lease.attemptId,
          role,
        });
        const check = await validateTaskReport(
          report,
          input.scope,
          store,
          materials.map((m) => m.id),
          this.requireChinese ? "zh-CN-v1" : "demo-legacy",
        );
        if (!check.valid) throw new ReportValidationError(check.issues);
        if (
          role === "code" &&
          (report.hypotheses.length ||
            report.conflicts.length ||
            report.missing.length)
        )
          await this.pool.query(
            "UPDATE tasks SET scope_dependencies=ARRAY['project','environment','version','timeStart','timeEnd'] WHERE id=$1",
            [id],
          );
        const accepted = await this.board.acceptArtifact(lease, {
          taskId: id,
          attemptId: lease.attemptId,
          scopeRevision: input.scope.revision,
          claims: report.facts,
          evidence: refs(report),
          openQuestions: report.missing,
          report,
        });
        if (accepted === "stale")
          throw new Error("Stale task result discarded");
        return report;
      } catch (error) {
        const unknown = (
          await new BudgetLedger(this.pool).balanceForInvestigation(input.id)
        ).blockedByUnknown;
        await this.board.failTask(
          lease,
          unknown,
          executionFailure(error, role, id, unknown),
        );
        throw error;
      } finally {
        clearInterval(timer);
      }
    };
    const outcomes =
      this.parallelism === 2
        ? await Promise.allSettled([work("code", code), work("log", logs)])
        : [
            ...(await Promise.allSettled([work("code", code)])),
            ...(await Promise.allSettled([work("log", logs)])),
          ];
    const workers = outcomes.flatMap((outcome, index) =>
      outcome.status === "fulfilled"
        ? [
            {
              role: (index === 0 ? "code" : "log") as "code" | "log",
              materials: (index === 0 ? code : logs).map((m) => m.name),
              report: outcome.value,
            },
          ]
        : [],
    );
    const merged = mergeWorkerReports(workers);
    const failures = (
      await this.pool.query(
        "SELECT f.detail FROM task_failures f JOIN tasks t ON t.id=f.task_id WHERE t.investigation_id=$1 AND f.scope_revision=$2 AND f.attempt_id=t.attempt_id AND t.status IN ('failed','waiting')",
        [input.id, input.scope.revision],
      )
    ).rows.map((r) => r.detail);
    if (failures.length) merged.failures = failures;
    if (
      missingRoles(
        input.materials,
        workers.map((w) => w.role),
      ).length
    )
      return {
        ...merged,
        missing: [
          ...merged.missing,
          "部分任务未完成，需要核对失败或未结算调用",
        ],
      };
    if (input.reviewEnabled === false) return merged;
    const targetSet = reviewTargets(workers);
    if (!targetSet.targets.length) return merged;
    let checked: Report;
    try {
      checked = await this.runner({
        ...input,
        role: "coordinator",
        reviewTargets: targetSet.targets,
        priorReports: workers.map((w) => mergeWorkerReports([w])),
      });
    } catch (error) {
      merged.failures = [
        ...(merged.failures ?? []),
        executionFailure(error, "coordinator"),
      ];
      return attachInquiry(
        merged,
        input.question ?? "调查问题",
        input.scope.revision,
        targetSet.targets,
        targetSet.omitted,
      );
    }
    const valid = await validateTaskReport(
      checked,
      input.scope,
      store,
      input.materials.map((m) => m.id),
      this.requireChinese ? "zh-CN-v1" : "demo-legacy",
    );
    if (!valid.valid) {
      merged.failures = [
        ...(merged.failures ?? []),
        executionFailure(
          new ReportValidationError(valid.issues),
          "coordinator",
        ),
      ];
      return attachInquiry(
        merged,
        input.question ?? "调查问题",
        input.scope.revision,
        targetSet.targets,
        targetSet.omitted,
      );
    }
    const combined = {
      ...merged,
      conflicts: [...new Set([...merged.conflicts, ...checked.conflicts])],
      missing: [...new Set([...merged.missing, ...checked.missing])],
      nextChecks: [...new Set([...merged.nextChecks, ...checked.nextChecks])],
    };
    return attachInquiry(
      combined,
      input.question ?? "调查问题",
      input.scope.revision,
      targetSet.targets,
      targetSet.omitted,
      checked,
    );
  }
}
