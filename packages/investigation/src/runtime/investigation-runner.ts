import type { NumberedSource } from "../report/format-review.js";
import { ReportReview } from "./report-review.js";
import { createDelegationTool } from "./delegation-tool.js";
import { createSourceTools } from "../sources/tools.js";
import {
  CITATION_REVIEW_POLICY,
  CITATION_REVIEW_PREFIX,
  needsCitationReview,
  unreviewedCitationReport,
} from "../report/citation-review.js";
import { ReportValidationError } from "../report/issues.js";
import { sameReviewTargets } from "../report/inquiry.js";
import { COMPACT_REVIEW_CONTRACT } from "../report/compact-review.js";
import { requiresClassifiedRelations } from "../report/relations.js";
import { plainModelReport } from "../report/quality.js";
import { renderTaskBrief, taskOutputContract } from "../tasks/brief.js";
import {
  OUTPUT_CONTRACT,
  validateGeneratedReport,
} from "../report/presentation.js";
import { MemoryDependencies } from "../memory/dependencies.js";
import { SkillRegistry } from "../skills/registry.js";
import { skillTool } from "../skills/load.js";
import type { RoutingService } from "../routing/service.js";
import { InvestigationContext, type ContextPolicy } from "../context/policy.js";
import {
  ensureContextReady,
  installBillionAdapter,
} from "../context/billion-adapter.js";
import "@deepseek-ai/dsh-system-prompt";
import {
  applyInvestigationToolPolicy,
  restrictInvestigationGlobals,
} from "./tool-policy.js";
import { createMemoryTools } from "../memory/tools.js";
import { globalMemoryTool } from "../personal/global-memory-runtime.js";
import { ExperienceStore } from "../memory/experience.js";
import type { Context } from "@deepseek-ai/cordis";
import "@deepseek-ai/dsh-agent";
import type { AgentHandle } from "@deepseek-ai/dsh-agent";
import {
  inspectSession,
  readSessionTerminal,
  validatedSessionReport,
} from "./session-recovery.js";
import "@deepseek-ai/dsh-tools";
import { SessionId } from "@deepseek-ai/dsh-session";
import { MessageId, ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { MaterialStore } from "../materials/store.js";
import { createMaterialTools } from "../materials/tools.js";
import type { InvestigationInput, Report } from "../investigation/types.js";
import type { ModelSelection } from "./port.js";
export class DshInvestigationRunner {
  private readonly active = new Map<
    string,
    { investigationId: string; runId?: string; handle: AgentHandle }
  >();
  constructor(
    private readonly ctx: Context,
    private readonly pool: Pool,
    private readonly materials: MaterialStore,
    private readonly selection: ModelSelection,
    private readonly contextPolicy: ContextPolicy = {
      mode: "native",
      maxInputTokens: 16000,
      protectedEvidenceIds: [],
    },
    private readonly routing?: RoutingService,
    private readonly reportTokens = 2048,
  ) {}
  async run(
    input: InvestigationInput,
    chosen = this.selection,
    parentSignal?: AbortSignal,
  ): Promise<Report> {
    parentSignal?.throwIfAborted();
    if (input.deadlineAt && Date.now() >= input.deadlineAt)
      throw Error("Investigation deadline reached");
    const key = input.taskId ?? input.id;
    const sessionId = SessionId(
      input.taskId
        ? `task-${input.taskId}-${input.attemptId}`
        : `investigation-${input.id}-r${input.scope.revision}`,
    );
    const recovered = await this.recoverReport(sessionId, input);
    if (recovered) return recovered;
    const skills = new SkillRegistry(this.pool),
      skill = await skills.pinned(input.id);
    if (skill)
      input = {
        ...input,
        skill: {
          name: skill.name,
          hash: skill.hash,
          description: skill.description,
        },
      };
    input = { ...input, citationReviewPolicy: CITATION_REVIEW_POLICY };
    const context = await new InvestigationContext(
      this.pool,
      this.materials,
      input.id,
    ).prepareInput(input, this.contextPolicy);
    input = context.input;

    await this.pool.query(
      "INSERT INTO investigation_sessions(session_id,investigation_id,task_id,attempt_id,scope_revision,scope_snapshot,material_ids,run_id) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::uuid[],$8::uuid) ON CONFLICT (session_id) DO NOTHING",
      [
        sessionId,
        input.id,
        input.taskId ?? null,
        input.attemptId ?? null,
        input.scope.revision,
        JSON.stringify(input.scope),
        input.materials.map((m) => m.id),
        input.runId ?? null,
      ],
    );
    if (!input.taskId && input.previousReport)
      await new MemoryDependencies(this.pool).inherit(
        sessionId,
        input.previousReport,
      );
    const globalMethod =
      input.memoryEnabled === true
        ? await globalMemoryTool(this.pool, sessionId, input.scope)
        : undefined;
    const sourceTools = await createSourceTools(this.pool, input, sessionId);
    // A delegated worker must inherit the model selected for the current report turn.
    const activeModel = { selection: chosen };
    const delegation = createDelegationTool(
      this.pool,
      this.materials,
      input,
      sessionId,
      (worker, signal) => this.run(worker, activeModel.selection, signal),
      (id) => this.cancelTask(id),
    );
    const handle = await this.ctx.agents.create({
      sessionId,
      meta: { cwd: process.cwd() },
      agentOptions: {
        provider: chosen.provider,
        model: chosen.model,
        reasoningEffort: chosen.effort
          ? ReasoningEffortId(chosen.effort)
          : undefined,
        maxTokens: this.reportTokens,
      },
      setup: (agentCtx) => {
        applyInvestigationToolPolicy(agentCtx);
        agentCtx.systemPrompt.section({
          name: "investigation-constraints",
          order: 1000,
          interpolate: false,
          text: context.protectedText,
        });
        for (const tool of [
          ...sourceTools,
          ...(delegation ? [delegation.tool] : []),
          ...(globalMethod ? [globalMethod] : []),
          ...createMaterialTools(this.materials, () =>
            input.materials.map((m) => m.id),
          ),
          ...(input.memoryEnabled === false
            ? []
            : createMemoryTools(
                new ExperienceStore(this.pool),
                input.scope,
                (hits) =>
                  new MemoryDependencies(this.pool).record(
                    sessionId,
                    hits,
                    input.scope,
                  ),
              )),
        ])
          agentCtx.tools.register(tool);
        if (skill) agentCtx.tools.register(skillTool(skills, skill));
      },
    });
    const deadlineTimer = input.deadlineAt
      ? setTimeout(
          () =>
            handle.agent.cancel({
              kind: "hook",
              reason: "Investigation deadline reached",
            }),
          Math.max(0, input.deadlineAt - Date.now()),
        )
      : undefined;
    const cancelWithParent = () =>
      handle.agent.cancel({
        kind: "hook",
        reason: "Primary investigation stopped",
      });
    parentSignal?.addEventListener("abort", cancelWithParent, { once: true });
    const attachDelegation = (report: Report) =>
      delegation?.attach(report) ?? report;
    try {
      parentSignal?.throwIfAborted();
      await ensureContextReady(this.ctx, this.contextPolicy.mode);
      if (this.contextPolicy.mode === "billion")
        installBillionAdapter(handle.agent.ctx);
      restrictInvestigationGlobals(handle.agent.ctx);
      this.active.set(key, {
        investigationId: input.id,
        runId: input.runId,
        handle,
      });
      return await this.generateReport(
        input,
        sessionId,
        handle,
        activeModel,
        attachDelegation,
        parentSignal,
      );
    } finally {
      parentSignal?.removeEventListener("abort", cancelWithParent);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (this.active.get(key)?.handle === handle) this.active.delete(key);
      await handle.dispose();
    }
  }

  private async recoverReport(
    sessionId: SessionId,
    input: InvestigationInput,
  ): Promise<Report | undefined> {
    const saved = await inspectSession(this.ctx, sessionId);
    const charges = await this.pool.query(
      "SELECT status FROM budget_attempts WHERE quote->>'sessionId'=$1",
      [sessionId],
    );
    if (saved.state === "completed") {
      if (
        (saved.metadata?.requiresReview || input.reviewTargets) &&
        (!saved.metadata?.requiresReview ||
          !sameReviewTargets(
            saved.metadata.reviewTargets,
            input.reviewTargets,
            saved.metadata.reviewContract === COMPACT_REVIEW_CONTRACT,
          ))
      )
        throw Error("Prior review target binding requires reconciliation");
      if (!charges.rowCount || charges.rows.some((r) => r.status !== "settled"))
        throw new Error("Prior result requires reconciliation");
      const report = await validatedSessionReport(
        saved,
        async (candidate) =>
          (
            await validateGeneratedReport(
              candidate,
              input.scope,
              this.materials,
              input.materials.map((m) => m.id),
              requiresClassifiedRelations(saved.metadata?.reviewContract),
            )
          ).valid,
      );
      if (!report) throw new Error("Prior result requires reconciliation");
      return {
        ...plainModelReport(report),
        outputContract: OUTPUT_CONTRACT,
      };
    }
    if (saved.state === "incomplete" || charges.rowCount)
      throw new Error("Prior session requires reconciliation");
    return undefined;
  }

  private async requestReportText(
    handle: AgentHandle,
    nextPrompt: string,
    parentSignal?: AbortSignal,
  ) {
    handle.agent.send(
      {
        id: MessageId(randomUUID()),
        role: "user",
        source: { kind: "user" },
        content: [{ type: "text", text: nextPrompt }],
      },
      "next-turn",
      true,
    );
    await handle.agent.whenIdle();
    parentSignal?.throwIfAborted();
    const events = handle.agent.session.snapshotEvents();
    const terminal = readSessionTerminal(events);
    if (terminal.state !== "completed") {
      if (terminal.reason === "max-tokens")
        throw new Error(
          `Report output exceeded ${this.reportTokens} token allowance; no automatic retry`,
        );
      if (terminal.reason === "missing-message")
        throw new Error("Agent produced no report");
      throw new Error("Agent did not complete report generation");
    }
    return terminal.text;
  }

  private async generateReport(
    input: InvestigationInput,
    sessionId: SessionId,
    handle: AgentHandle,
    activeModel: { selection: ModelSelection },
    attachDelegation: (report: Report) => Report,
    parentSignal?: AbortSignal,
  ): Promise<Report> {
    const review = new ReportReview(
      this.pool,
      this.materials,
      input,
      sessionId,
    );
    let formatSources: NumberedSource[] | undefined;
    let citationDraft: Report | undefined;
    try {
      let nextPrompt = renderTaskBrief(input);
      let unresolved: Report | undefined;
      for (let turn = 1; turn <= 2; turn++) {
        const lastTurn = turn === 2;
        parentSignal?.throwIfAborted();
        if (input.deadlineAt && Date.now() >= input.deadlineAt)
          throw Error("Investigation deadline reached");
        const text = await this.requestReportText(
          handle,
          nextPrompt,
          parentSignal,
        );
        const reviewingCitations = nextPrompt.startsWith(
          CITATION_REVIEW_PREFIX,
        );
        const reply = await review.assess(text, {
          reviewingCitations,
          formatSources,
          citationDraft,
        });
        if (reply.kind === "invalid") {
          if (!this.routing || lastTurn)
            throw new ReportValidationError(reply.issues, lastTurn);

          const repair = await (reply.repairPresentation
            ? this.routing.repairPresentation(input, activeModel.selection)
            : this.routing.repair(input, activeModel.selection));
          if (
            !repair.selection ||
            (repair.action !== "upgrade" &&
              ![
                "bounded-format-repair",
                "bounded-presentation-repair",
              ].includes(repair.reasonCode))
          )
            throw new ReportValidationError(reply.issues, false);
          selectModel(handle, activeModel, repair.selection);
          const followUp = await review.repairPrompt(reply);
          formatSources = followUp.sources;
          nextPrompt = followUp.prompt;
          continue;
        }
        let report = reply.report;
        if (reviewingCitations) return attachDelegation(report);
        if (needsCitationReview(input, report)) {
          if (lastTurn)
            return attachDelegation(
              unreviewedCitationReport(report, "修正轮次已用尽"),
            );
          const followUp = await review.prepareCitationReview(
            report,
            taskOutputContract(input),
          );
          if (followUp.prompt === undefined)
            return attachDelegation(
              unreviewedCitationReport(report, followUp.reason),
            );
          citationDraft = report;
          nextPrompt = followUp.prompt;
          continue;
        }
        if (unresolved && !report.conflicts.length) {
          // A new citation alone is not evidence that a prior conflict was resolved.
          report = { ...report, conflicts: unresolved.conflicts };
        }
        if (
          input.reviewSources ||
          !this.routing ||
          lastTurn ||
          (!report.missing.length && !report.conflicts.length)
        )
          return attachDelegation(report);
        const decision = await this.routing.review(
          input,
          report,
          activeModel.selection,
        );
        if (decision.action !== "upgrade" || !decision.selection)
          return attachDelegation(report);
        unresolved = report;
        selectModel(handle, activeModel, decision.selection);
        nextPrompt =
          "报告存在未消解冲突。核对所选材料中可引用的新证据；无法消解时保留冲突，不凭模型强弱宣布解决。返回完整报告 JSON。";
      }
      throw Error("Report repair limit reached");
    } catch (error) {
      if (citationDraft)
        return attachDelegation(
          unreviewedCitationReport(citationDraft, "检查中断或返回未通过校验"),
        );
      throw error;
    }
  }
  async cancelTask(taskId: string): Promise<void> {
    const entry = this.active.get(taskId);
    if (entry) {
      entry.handle.agent.cancel({ kind: "user" });
      await entry.handle.agent.whenIdle();
    }
  }
  async cancelInvestigation(id: string, runId?: string): Promise<void> {
    await Promise.all(
      [...this.active.entries()]
        .filter(
          ([, v]) =>
            v.investigationId === id &&
            (runId === undefined || v.runId === runId),
        )
        .map(([key]) => this.cancelTask(key)),
    );
  }
}

function selectModel(
  handle: AgentHandle,
  activeModel: { selection: ModelSelection },
  selection: ModelSelection,
) {
  activeModel.selection = selection;
  handle.agent.model.select({
    provider: selection.provider,
    model: selection.model,
    ...(selection.effort
      ? { reasoningEffort: ReasoningEffortId(selection.effort) }
      : {}),
  });
}
