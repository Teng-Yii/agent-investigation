import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import type { Pool } from "pg";
import { remainingCalls } from "../budget/call-capacity.js";
import { BudgetLedger } from "../budget/ledger.js";
import type { InvestigationInput, Report } from "../investigation/types.js";
import type { MaterialStore } from "../materials/store.js";
import { partialReport } from "../report/render.js";
import { compatibleMaterial } from "../report/validate.js";
import { TaskBoard } from "../tasks/board.js";
import { CooperativeRunner } from "../tasks/coordinator.js";
import { materialInputs, roleMaterials } from "../tasks/report-contract.js";
import { teamDispatchAllowed } from "../team/dispatch.js";
import { resolveBudgetScope } from "./budget-scope.js";

type DelegationResult = {
  status: "completed" | "partial" | "unavailable";
  report: Report;
};

const unavailable = (reason: string): DelegationResult => ({
  status: "unavailable",
  report: partialReport(reason),
});

export function createDelegationTool(
  pool: Pool,
  store: MaterialStore,
  input: InvestigationInput,
  sessionId: string,
  runWorker: (
    input: InvestigationInput,
    signal: AbortSignal,
  ) => Promise<Report>,
  cancelTask: (id: string) => Promise<void>,
) {
  if (!input.cooperationEnabled || input.role || input.taskId || !input.runId)
    return undefined;

  const boundMaterials = async (signal: AbortSignal): Promise<string[]> => {
    signal.throwIfAborted();
    const row = (
      await pool.query<{ material_ids: string[] }>(
        `SELECT s.material_ids
         FROM investigation_sessions s JOIN investigations i ON i.id=s.investigation_id
         WHERE s.session_id=$1 AND s.investigation_id=$2 AND s.run_id=$3 AND s.task_id IS NULL
           AND i.run_id=s.run_id AND s.scope_revision=$4 AND i.scope=$5::jsonb
           AND s.material_ids <@ i.material_ids`,
        [
          sessionId,
          input.id,
          input.runId,
          input.scope.revision,
          JSON.stringify(input.scope),
        ],
      )
    ).rows[0];
    if (
      !row ||
      !(await resolveBudgetScope(pool, sessionId)) ||
      !(await teamDispatchAllowed(pool, input.id))
    )
      throw Error("调查运行、材料或授权范围已变化，停止协作");
    signal.throwIfAborted();
    return row.material_ids;
  };

  const delegate = async (signal: AbortSignal): Promise<DelegationResult> => {
    const ids = await boundMaterials(signal);
    // Source collection updates the authoritative investigation and session bindings.
    const snapshots = await Promise.all(ids.map((id) => store.get(id)));
    if (snapshots.some((item) => !compatibleMaterial(item, input.scope)))
      throw Error("协作材料超出当前调查范围");
    const materials = materialInputs(snapshots);
    if (
      !roleMaterials(materials, "code").length ||
      !roleMaterials(materials, "log").length
    )
      return unavailable("协作未启动，需要同时选定代码与日志或其他运行材料");

    const balance = await new BudgetLedger(pool).balanceForInvestigation(
      input.id,
    );
    const lastQuote = (
      await pool.query<{ maximum_units: string }>(
        "SELECT maximum_units FROM budget_attempts WHERE account_id=$1 AND quote->>'sessionId'=$2 AND status='settled' ORDER BY created_at DESC LIMIT 1",
        [input.id, sessionId],
      )
    ).rows[0];
    const maximum = lastQuote ? BigInt(lastQuote.maximum_units) : undefined;
    if (
      balance.blockedByUnknown ||
      maximum === undefined ||
      balance.available.units < maximum ||
      (await remainingCalls(pool, input.id)) < 3
    )
      return unavailable(
        "协作未启动，当前可用预算、调用次数或费用状态不足以支持两项任务及主调查汇总",
      );

    await boundMaterials(signal);
    const report = await new CooperativeRunner(
      pool,
      new TaskBoard(pool),
      async (worker) => {
        await boundMaterials(signal);
        const report = await runWorker(worker, signal);
        await boundMaterials(signal);
        return report;
      },
      cancelTask,
      balance.available.units >= maximum * 2n ? 2 : 1,
      true,
    ).run({
      id: input.id,
      runId: input.runId,
      deadlineAt: input.deadlineAt,
      scope: input.scope,
      question: input.question,
      notes: input.notes,
      contextMode: input.contextMode,
      materials,
      cooperationEnabled: false,
      memoryEnabled: false,
      reviewEnabled: false,
    });
    return {
      status:
        report.missing.length || report.failures?.length
          ? "partial"
          : "completed",
      report,
    };
  };

  // The runner does not resume or replay an incomplete session. Within this active
  // session, latch the attempt before dispatch, including incomplete outcomes.
  let attempted: Promise<DelegationResult> | undefined;
  let result: DelegationResult | undefined;
  const tool: ToolDefinition = {
    name: "investigation_delegate",
    description:
      "当前已绑定代码与运行材料时，可把独立分析交给代码和日志角色。若需采集源数据，先完成 source_collect。无需参数。工作 Agent 只读已授权快照，共用当前预算。同一轮仅执行一次。由主调查结合返回的引用、失败和缺口核对材料，再综合当前事实和假设。",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    output: {
      schema: {},
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
    },
    execute: async (_args, { signal }) => {
      attempted ??= delegate(signal);
      const outcome = await attempted;
      await boundMaterials(signal);
      result = outcome;
      return outcome;
    },
  };
  return {
    tool,
    attach(report: Report): Report {
      if (!result) return report;
      const worker = result.report;
      // Local evidence gaps remain attributed to their roles. Execution gaps
      // persist even when the primary omits them from its final narrative.
      const executionIncomplete =
        worker.localNotes?.length !== 2 || worker.failures?.length;
      return {
        ...report,
        missing: executionIncomplete
          ? [...new Set([...report.missing, ...worker.missing])]
          : report.missing,
        ...(worker.localNotes?.length ? { localNotes: worker.localNotes } : {}),
        ...(worker.failures?.length ? { failures: worker.failures } : {}),
      };
    },
  };
}
