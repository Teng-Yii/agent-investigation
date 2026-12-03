import { COMPACT_REVIEW_CONTRACT } from "../report/compact-review.js";
import { requiresClassifiedRelations } from "../report/relations.js";
import {
  mergeWorkerReports,
  plainModelReport,
  reviewMaterialClaims,
  type WorkerReport,
} from "../report/quality.js";
import type { Pool } from "pg";
import type {
  SessionMetadata,
  SessionOutcome,
} from "../runtime/session-recovery.js";
import { validatedSessionReport } from "../runtime/session-recovery.js";
import {
  attachInquiry,
  reviewTargets,
  sameReviewTargets,
} from "../report/inquiry.js";
import { BudgetLedger } from "../budget/ledger.js";
import { MaterialStore } from "../materials/store.js";
import {
  materialInputs,
  roleMaterials,
  matchesMaterials,
  missingRoles,
  validateTaskReport,
  type RecoveryContract,
} from "./report-contract.js";
import { partialReport } from "../report/render.js";
import { TaskBoard } from "./board.js";
import { InputProcessor } from "../events/input-processor.js";
import { MemoryDependencies } from "../memory/dependencies.js";
import { Reconciler } from "./reconcile.js";
import { publishInvestigationReport } from "../investigation/publication.js";
import type { Report } from "../investigation/types.js";
/** Call once only after proving the previous runtime is gone and acquiring exclusive DB ownership. Never dispatches a model. */
export class StartupRecovery {
  constructor(
    private readonly pool: Pool,
    private readonly read: (session: string) => Promise<SessionOutcome>,
    private readonly contract: RecoveryContract = "zh-CN-v1",
  ) {}
  async recover(): Promise<void> {
    const ledger = new BudgetLedger(this.pool),
      store = new MaterialStore(this.pool),
      board = new TaskBoard(this.pool);
    for (const a of (
      await this.pool.query(
        "SELECT id,dispatched_at FROM budget_attempts WHERE status='reserved'",
      )
    ).rows) {
      if (a.dispatched_at) await ledger.markUnknown(a.id);
      else await ledger.releaseUnsent(a.id);
    }
    const inputIds = (
      await this.pool.query(
        "SELECT DISTINCT investigation_id FROM investigation_outbox WHERE processed_at IS NULL AND (kind LIKE 'input.%' OR kind='runtime.cancel')",
      )
    ).rows;
    for (const r of inputIds)
      await new InputProcessor(this.pool, board, async () => {}).drain(
        r.investigation_id,
      );
    await new MemoryDependencies(this.pool).invalidateConsumers(async () => {});
    await this.pool.query(
      "UPDATE tasks SET lease_expires=now()-interval '1 second' WHERE status='running'",
    );
    for (const inv of (
      await this.pool.query(
        `SELECT i.*,w.cooperation_enabled FROM investigations i
         LEFT JOIN workbench_settings w ON w.investigation_id=i.id
         WHERE i.status IN ('running','queued','paused_budget')`,
      )
    ).rows) {
      const sessions = (
        await this.pool.query(
          "SELECT * FROM investigation_sessions WHERE investigation_id=$1 AND scope_revision=$2",
          [inv.id, inv.scope.revision],
        )
      ).rows;
      const selected = materialInputs(
        await Promise.all(
          (inv.material_ids as string[]).map((id) => store.get(id)),
        ),
      );
      let reviewRequest: SessionMetadata | undefined;
      const qualified = async (
        binding: (typeof sessions)[number],
        allowed: string[],
      ): Promise<Report | undefined> => {
        const sessionId = binding.session_id;
        const bound = binding.material_ids as string[];
        if (
          !bound?.length ||
          bound.length !== allowed.length ||
          bound.some((id) => !allowed.includes(id)) ||
          binding.run_id !== inv.run_id
        )
          return;
        const saved = await this.read(sessionId);
        if (!binding.task_id && saved.metadata?.requiresReview)
          reviewRequest = saved.metadata;
        const fees = (
          await this.pool.query(
            "SELECT status FROM budget_attempts WHERE quote->>'sessionId'=$1 AND dispatched_at IS NOT NULL",
            [sessionId],
          )
        ).rows;
        if (
          saved.state === "completed" &&
          fees.length &&
          fees.every((a) => a.status === "settled")
        ) {
          const report = await validatedSessionReport(
            saved,
            async (candidate) =>
              (
                await validateTaskReport(
                  candidate,
                  inv.scope,
                  store,
                  allowed,
                  this.contract,
                  requiresClassifiedRelations(saved.metadata?.reviewContract),
                )
              ).valid,
          );
          if (report) return plainModelReport(report);
        }
      };
      let report: Report | undefined;
      for (const s of sessions.filter((s) => !s.task_id)) {
        try {
          report = await qualified(s, inv.material_ids);
        } catch {}
        if (report) break;
      }
      // A coordinator response is a review of the durable worker reports, not
      // a replacement for them. Never promote its raw claims on recovery.
      const rootReview = reviewRequest ? report : undefined;
      if (reviewRequest) report = undefined;
      const hasRootReport = !!report;
      const awaitingPrimary =
        inv.cooperation_enabled === true && !hasRootReport;
      if (!report) {
        await new Reconciler(this.pool, board, async (task) => {
          const binding = sessions.find(
            (s) => s.task_id === task.id && s.attempt_id === task.attempt_id,
          );
          if (!binding) return { state: "unknown" };
          if (task.role !== "code" && task.role !== "log")
            return { state: "unknown" };
          const assigned = roleMaterials(selected, task.role);
          if (!matchesMaterials(task.request_key, assigned))
            return { state: "unknown" };
          const r = await qualified(
            binding,
            assigned.map((m) => m.id),
          );
          return r
            ? {
                state: "completed",
                artifact: {
                  taskId: task.id,
                  attemptId: task.attempt_id!,
                  scopeRevision: inv.scope.revision,
                  claims: r.facts,
                  evidence: [...r.facts, ...r.hypotheses].flatMap(
                    (c) => c.evidence,
                  ),
                  openQuestions: r.missing,
                  report: r,
                },
              }
            : { state: "unknown" };
        }).reconcile(inv.id);
      }
      const artifacts = (
        await this.pool.query(
          "SELECT a.payload,t.role,t.request_key,t.id FROM task_artifacts a JOIN tasks t ON t.id=a.task_id WHERE a.valid AND a.scope_revision=$2 AND t.investigation_id=$1 AND t.status='succeeded'",
          [inv.id, inv.scope.revision],
        )
      ).rows;
      const valid: WorkerReport[] = [];
      for (const a of artifacts) {
        if (!["code", "log"].includes(a.role)) continue;
        const assigned = roleMaterials(selected, a.role);
        if (!matchesMaterials(a.request_key, assigned)) {
          await this.pool.query(
            "WITH invalidated AS (UPDATE tasks SET status='invalidated' WHERE id=$1 RETURNING id) UPDATE task_artifacts SET valid=false WHERE task_id IN (SELECT id FROM invalidated)",
            [a.id],
          );
          continue;
        }
        if (
          ["code", "log"].includes(a.role) &&
          a.payload.report &&
          (
            await validateTaskReport(
              a.payload.report,
              inv.scope,
              store,
              assigned.map((m) => m.id),
              this.contract,
            )
          ).valid
        )
          valid.push({
            role: a.role,
            materials: assigned.map((m) => m.name),
            report: plainModelReport(a.payload.report),
          });
      }
      valid.sort((a, b) => a.role.localeCompare(b.role));
      if (valid.length) {
        const workers = mergeWorkerReports(valid);
        report = report
          ? { ...report, localNotes: workers.localNotes }
          : awaitingPrimary
            ? {
                ...partialReport(
                  "主调查在生成汇总前中断。已保留角色任务成果，等待继续调查。",
                ),
                localNotes: workers.localNotes,
              }
            : workers;
      }
      const gaps = hasRootReport
        ? []
        : missingRoles(
            selected,
            valid.map((w) => w.role),
          );
      const targets = reviewTargets(valid);
      if (
        !awaitingPrimary &&
        (reviewRequest ||
          (!hasRootReport &&
            !gaps.length &&
            valid.length > 1 &&
            targets.targets.length))
      ) {
        const checked =
          !gaps.length &&
          reviewRequest?.role === "coordinator" &&
          sameReviewTargets(
            reviewRequest.reviewTargets,
            targets.targets,
            reviewRequest.reviewContract === COMPACT_REVIEW_CONTRACT,
          )
            ? rootReview
            : undefined;
        const base = report ?? mergeWorkerReports(valid);
        report = attachInquiry(
          checked
            ? {
                ...base,
                conflicts: [
                  ...new Set([...base.conflicts, ...checked.conflicts]),
                ],
                missing: [...new Set([...base.missing, ...checked.missing])],
                nextChecks: [
                  ...new Set([...base.nextChecks, ...checked.nextChecks]),
                ],
              }
            : base,
          inv.question ?? "调查问题",
          inv.scope.revision,
          targets.targets,
          targets.omitted,
          checked,
        );
      }
      if (report) {
        const failures = (
          await this.pool.query(
            "SELECT f.detail FROM task_failures f JOIN tasks t ON t.id=f.task_id WHERE t.investigation_id=$1 AND f.scope_revision=$2 AND f.attempt_id=t.attempt_id AND t.status IN ('failed','waiting')",
            [inv.id, inv.scope.revision],
          )
        ).rows.map((r) => r.detail);
        if (failures.length) report.failures = failures;
      }
      if (report && gaps.length)
        report.missing.push(
          `重启后缺少有效角色结果：${gaps.join("、")}；没有重新调用模型`,
        );
      if (report)
        report = await reviewMaterialClaims(report, (ref) =>
          store.readEvidence(ref),
        );
      const unknown = (await ledger.balanceForInvestigation(inv.id))
        .blockedByUnknown;
      const status = unknown
        ? "paused_budget"
        : report && !awaitingPrimary
          ? report.missing.length || report.conflicts.length
            ? "partial"
            : "completed"
          : "waiting_user";
      report ??= partialReport(
        "服务重启后未找到可安全重放的完整结果；未自动重新发送请求",
      );
      await publishInvestigationReport(this.pool, {
        id: inv.id,
        revision: inv.scope.revision,
        runId: inv.run_id,
        status,
        report,
        error: "Recovered without model dispatch",
        recovery: true,
      });
    }
  }
}
