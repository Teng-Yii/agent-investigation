import {
  numberedSources,
  numberedEvidenceErrors,
  draftEvidenceDiagnostics,
  type NumberedSource,
} from "../report/format-review.js";
import { BudgetLedger } from "../budget/ledger.js";
import { remainingCalls } from "../budget/call-capacity.js";
import {
  citationReviewPrompt,
  citationReviewEligible,
  numberedRepairPrompt,
  needsCitationReview,
} from "../report/citation-review.js";
import {
  type ValidationIssue,
  ReportValidationError,
  validationIssues,
  issueErrors,
} from "../report/issues.js";
import {
  decodeCompactReview,
  compactReviewOutput,
  COMPACT_REVIEW_CONTRACT,
} from "../report/compact-review.js";
import { parseReportJson, ReportJsonError } from "../report/json.js";
import { reviewRelationErrors } from "../report/relations.js";
import { reportStructureErrors, isWorkerRole } from "../report/contract.js";
import { plainModelReport } from "../report/quality.js";
import { taskOutputContract } from "../tasks/brief.js";
import {
  OUTPUT_CONTRACT,
  evidencePresentationIssues,
  reportOutputInstruction,
} from "../report/presentation.js";
import type { Pool } from "pg";
import type { InvestigationInput, Report } from "../investigation/types.js";
import type { MaterialStore } from "../materials/store.js";
import { validateReport } from "../report/validate.js";

type InvalidReply = {
  kind: "invalid";
  text: string;
  parsed: unknown;
  report?: Report;
  issues: ValidationIssue[];
  repairPresentation: boolean;
  relationErrors?: string[];
  useNumberedSources: boolean;
};

/** Inspects a model reply and prepares a bounded follow-up against the same evidence and budget. */
export class ReportReview {
  constructor(
    private readonly pool: Pool,
    private readonly materials: MaterialStore,
    private readonly input: InvestigationInput,
    private readonly sessionId: string,
  ) {}

  async assess(
    text: string,
    {
      reviewingCitations,
      formatSources,
      citationDraft,
    }: {
      reviewingCitations: boolean;
      formatSources?: NumberedSource[];
      citationDraft?: Report;
    },
  ): Promise<{ kind: "valid"; report: Report } | InvalidReply> {
    const input = this.input;
    let report: Report | undefined;
    let parsed: unknown;
    let protocolError: string | undefined;
    try {
      parsed = parseReportJson(text);
    } catch (error) {
      if (error instanceof ReportJsonError) protocolError = error.message;
    }
    if (parsed && input.reviewSources) {
      try {
        report = decodeCompactReview(
          parsed,
          input.reviewTargets!,
          input.reviewSources,
          input.omittedReviewSources,
          COMPACT_REVIEW_CONTRACT,
        );
      } catch (error) {
        protocolError =
          error instanceof Error ? error.message : "Invalid compact review";
      }
    } else report = parsed as Report | undefined;
    const modelErrors = report
      ? reportStructureErrors(
          report,
          isWorkerRole(input.role) ? "worker" : "model",
        )
      : [protocolError ?? "Invalid report structure"];
    if (report && !modelErrors.length) {
      if (formatSources)
        modelErrors.push(...numberedEvidenceErrors(report, formatSources));
      else if (input.reviewTargets || (reviewingCitations && !citationDraft))
        modelErrors.push(...reviewRelationErrors(report, true));
    }
    const sourceCheck =
      report && !modelErrors.length
        ? await validateReport(
            report,
            input.scope,
            this.materials,
            input.materials.map((m) => m.id),
          )
        : { valid: false, errors: modelErrors };
    const presentation =
      report && sourceCheck.valid
        ? await evidencePresentationIssues(report, input.scope, this.materials)
        : [];
    const issues = [
      ...validationIssues(
        sourceCheck.errors,
        modelErrors.length ? "REPORT_STRUCTURE" : "SOURCE_VALIDATION",
      ),
      ...presentation,
    ];

    if (report && sourceCheck.valid && !presentation.length) {
      return {
        kind: "valid",
        report: {
          ...plainModelReport(report),
          outputContract: OUTPUT_CONTRACT,
        },
      };
    }
    return {
      kind: "invalid",
      text,
      report,
      parsed,
      issues,
      repairPresentation: presentation.length > 0,
      relationErrors: sourceCheck.onlyReviewRelationErrors
        ? sourceCheck.errors
        : undefined,
      // A truncated JSON object stays on the ordinary format-repair path.
      useNumberedSources:
        citationReviewEligible(input) &&
        Boolean(
          (protocolError?.startsWith("JSON_SYNTAX") &&
            !text.trimStart().startsWith("{")) ||
            (parsed &&
              typeof parsed === "object" &&
              !Array.isArray(parsed) &&
              modelErrors.length > 0) ||
            sourceCheck.reviewEvidenceErrors,
        ),
    };
  }

  async prepareCitationReview(report: Report, instructions: string) {
    return this.checkReviewAllowance(
      await citationReviewPrompt(
        report,
        (ref) => this.materials.readEvidence(ref),
        this.input.materials.map((m) => m.id),
        instructions,
      ),
    );
  }

  private async checkReviewAllowance(reviewPrompt: string | null) {
    if (!reviewPrompt)
      return { reason: "自检输入超过上限", oversized: true } as const;
    const balance = await new BudgetLedger(this.pool).balanceForInvestigation(
      this.input.id,
    );
    const priorQuote = (
      await this.pool.query(
        "SELECT maximum_units FROM budget_attempts WHERE quote->>'sessionId'=$1 AND status='settled' ORDER BY created_at DESC LIMIT 1",
        [this.sessionId],
      )
    ).rows[0];
    if (
      (this.input.deadlineAt && Date.now() >= this.input.deadlineAt) ||
      balance.blockedByUnknown ||
      (await remainingCalls(this.pool, this.input.id)) < 1 ||
      !priorQuote ||
      balance.available.units < BigInt(priorQuote.maximum_units)
    )
      return { reason: "预算、次数、期限或费用状态不允许" } as const;
    return { prompt: reviewPrompt } as const;
  }

  async repairPrompt(
    reply: InvalidReply,
  ): Promise<{ prompt: string; sources?: NumberedSource[] }> {
    const input = this.input;
    const { text, report, parsed, issues, relationErrors } = reply;
    if (report && relationErrors && needsCitationReview(input, report)) {
      const review = await this.prepareCitationReview(
        report,
        "同时修正以下评议关系，保留引文并移动到正确分组：" +
          relationErrors.join("；") +
          "\n" +
          taskOutputContract(input),
      );
      if (review.prompt !== undefined) {
        // The repair uses this turn for review; its invalid input is never a fallback.
        return { prompt: review.prompt };
      }
      if (!review.oversized) throw new ReportValidationError(issues, false);
    }
    if (reply.useNumberedSources) {
      const sources = await numberedSources(input, (id) =>
        this.materials.get(id),
      );
      if (sources) {
        const review = await this.checkReviewAllowance(
          numberedRepairPrompt(text, sources, taskOutputContract(input), [
            ...issueErrors(issues),
            ...draftEvidenceDiagnostics(parsed, sources),
          ]),
        );
        if (review.prompt !== undefined) {
          return { prompt: review.prompt, sources };
        }
        if (!review.oversized) throw new ReportValidationError(issues, false);
      }
    }
    const prompt =
      (input.reviewSources
        ? compactReviewOutput(input.reviewTargets ?? [])
        : reportOutputInstruction(input.scope) +
          "\n" +
          taskOutputContract(input)) +
      "\n上次报告未通过校验（" +
      issueErrors(issues).join(", ") +
      (input.reviewSources
        ? "）。只修正错误并返回紧凑reviews对象，缺证据保持unresolved，不补造事实。"
        : "）。修正语言、范围或结构错误，保留有效证据，不补造事实；缺证据写 missing。返回完整中文报告 JSON。");
    return { prompt };
  }
}
