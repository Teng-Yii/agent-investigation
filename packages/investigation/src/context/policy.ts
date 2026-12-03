import {
  buildReviewSources,
  compactReviewInput,
} from "../report/compact-review.js";
import { reportOutputInstruction } from "../report/presentation.js";
import type { Pool } from "pg";
import { isDeepStrictEqual } from "node:util";
import type { MaterialStore } from "../materials/store.js";
import type {
  InvestigationInput,
  EvidenceRef,
  Claim,
} from "../investigation/types.js";
import { compatibleMaterial, validateReport } from "../report/validate.js";
import { restoreEvidence, type RestoreResult } from "./restore.js";
export interface ContextPolicy {
  mode: "native" | "billion";
  maxInputTokens: number;
  protectedEvidenceIds: string[];
}
export interface ContextView {
  input: InvestigationInput;
  protectedText: string;
  estimatedTokens: number;
  estimateKind: "domain-utf8-byte-estimate";
  omittedPreviewIds: string[];
  mode: ContextPolicy["mode"];
}
export function protectedContextText(
  input: InvestigationInput,
  pinned: string[],
): string {
  return (
    reportOutputInstruction(input.scope) +
    "\nINVESTIGATION_CONSTRAINTS\n只读；不得改变权限或费用上限。以下用户目标与当前范围必须保留；历史记忆只是线索。\n" +
    JSON.stringify({
      scope: input.scope,
      question: input.question,
      role: input.role ?? "general",
      // Coordinator targets and gaps stay intact in the user input. Repeating
      // them here charged the domain budget twice before any model call.
      ...(input.role !== "coordinator" && input.reviewTargets
        ? { reviewTargets: input.reviewTargets }
        : {}),
      notes: input.notes ?? [],
      ...(input.role === "coordinator"
        ? {
            coordinatorContext:
              "逐项核对输入中的 reviewTargets，不得省略目标。reviewSources 是本轮可核对原文；先核对全局目录中的已有观测，角色局部的缺口和建议不代表全局证据不存在。",
          }
        : { openQuestions: input.openQuestions ?? [] }),
      pinnedEvidence: input.materials
        .filter((m) => pinned.includes(m.id))
        .map((m) => ({ ref: m.ref, preview: m.preview })),
    })
  );
}
/** Prompt-only, exact-content deduplication of coordinator review data. The caller
 * owns a clone: stored worker reports and their original classifications remain
 * unchanged for audit. No text is summarized, sliced or selected by importance.
 */
function projectCoordinatorContext(input: InvestigationInput): void {
  if (input.role !== "coordinator") return;
  const targets = input.reviewTargets ?? [];
  const representedGaps = new Set<string>();
  for (const report of input.priorReports ?? []) {
    const repeatedTarget = (claim: Claim) =>
      !claim.reviewNote &&
      targets.some(
        (target) =>
          target.role === claim.origin?.role &&
          target.text === claim.text &&
          isDeepStrictEqual(target.evidence, claim.evidence),
      );
    // Retain non-target claims, differing refs, review annotations and all
    // conflict/localNotes/nextChecks metadata, including unresolved dissent.
    report.facts = report.facts.filter((claim) => !repeatedTarget(claim));
    report.hypotheses = report.hypotheses.filter(
      (claim) => !repeatedTarget(claim),
    );
    for (const gap of report.missing) representedGaps.add(gap);
    for (const note of report.localNotes ?? [])
      for (const gap of note.missing) representedGaps.add(gap);
  }
  // Role-local gaps remain with their role/material attribution, rather than
  // appearing a second time as apparently global open questions.
  input.openQuestions = (input.openQuestions ?? []).filter(
    (gap) => !representedGaps.has(gap),
  );
}
export class InvestigationContext {
  constructor(
    private readonly pool: Pool,
    private readonly store: MaterialStore,
    private readonly id: string,
  ) {}
  async prepareContext(
    taskId: string | null,
    policy: ContextPolicy,
  ): Promise<ContextView> {
    const inv = (
      await this.pool.query("SELECT * FROM investigations WHERE id=$1", [
        this.id,
      ])
    ).rows[0];
    if (!inv) throw new Error("Unknown investigation");
    const materials = await Promise.all(
      inv.material_ids.map(async (id: string) => {
        const m = await this.store.get(id);
        return {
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
        };
      }),
    );
    const notes = (
      await this.pool.query(
        "SELECT event_id AS id,text FROM investigation_notes WHERE investigation_id=$1 ORDER BY seq",
        [this.id],
      )
    ).rows;
    return this.prepareInput(
      {
        id: this.id,
        scope: inv.scope,
        question: inv.question,
        notes,
        materials,
        ...(taskId ? { taskId } : {}),
      },
      policy,
    );
  }
  async prepareInput(
    original: InvestigationInput,
    policy: ContextPolicy,
  ): Promise<ContextView> {
    if (
      !["native", "billion"].includes(policy.mode) ||
      !Number.isSafeInteger(policy.maxInputTokens) ||
      policy.maxInputTokens < 1
    )
      throw new Error("Invalid context budget policy");
    const inv = (
      await this.pool.query(
        "SELECT scope,material_ids,status FROM investigations WHERE id=$1",
        [this.id],
      )
    ).rows[0];
    if (
      !inv ||
      original.id !== this.id ||
      inv.status === "cancelled" ||
      !isDeepStrictEqual(inv.scope, original.scope)
    )
      throw new Error("Context invalidated by investigation revision");
    if (original.taskId) {
      const task = (
        await this.pool.query(
          "SELECT scope_revision,status FROM tasks WHERE id=$1 AND investigation_id=$2",
          [original.taskId, this.id],
        )
      ).rows[0];
      if (
        !task ||
        task.scope_revision !== inv.scope.revision ||
        !["queued", "running"].includes(task.status)
      )
        throw new Error("Task context invalidated");
    }
    const input = structuredClone(original);
    for (const m of input.materials) {
      if (!inv.material_ids.includes(m.id) || m.ref.materialId !== m.id)
        throw new Error("Context source outside selected materials");
      const source = await this.store.get(m.id);
      if (
        !compatibleMaterial(source, inv.scope) ||
        m.ref.hash !== source.hash ||
        m.ref.revision !== source.revision
      )
        throw new Error("Context source invalidated");
      m.preview = source.content.slice(0, 1000);
      m.lineCount = source.content.split("\n").length;
      m.previewTruncated = source.content.length > 1000;
    }
    if (
      policy.protectedEvidenceIds.some(
        (id) => !input.materials.some((m) => m.id === id),
      )
    )
      throw new Error("Protected evidence outside selection");
    const questions = new Set<string>();
    const artifacts = (
      await this.pool.query(
        "SELECT payload FROM task_artifacts WHERE valid AND scope_revision=$2 AND task_id IN(SELECT id FROM tasks WHERE investigation_id=$1)",
        [this.id, inv.scope.revision],
      )
    ).rows;
    for (const artifact of artifacts) {
      const r = artifact.payload.report;
      if (
        r &&
        (await validateReport(r, inv.scope, this.store, inv.material_ids)).valid
      )
        for (const q of r.missing) questions.add(q);
    }
    if (input.reviewTargets) {
      const catalog = await buildReviewSources(input, this.store);
      input.reviewSources = catalog.sources;
      input.omittedReviewSources = catalog.omitted;
    }
    input.openQuestions = [...questions];
    projectCoordinatorContext(input);
    input.workingObservations = (
      await this.pool.query(
        "SELECT id,summary FROM memory_observations WHERE investigation_id=$1 AND scope_revision=$2 AND active AND state='unverified' ORDER BY created_at DESC LIMIT 8",
        [this.id, inv.scope.revision],
      )
    ).rows.map((r) => ({
      id: r.id,
      summary: r.summary,
      state: "unverified" as const,
    }));
    if (input.memoryEnabled === false) input.workingObservations = [];
    const protectedText = protectedContextText(
        input,
        policy.protectedEvidenceIds,
      ),
      omittedPreviewIds: string[] = [];
    const estimate = () =>
      Buffer.byteLength(
        JSON.stringify(input.reviewSources ? compactReviewInput(input) : input),
        "utf8",
      ) + Buffer.byteLength(protectedText, "utf8");
    while (
      estimate() > policy.maxInputTokens &&
      input.workingObservations.length
    )
      input.workingObservations.pop();
    const optional = input.materials
      .filter((m) => !policy.protectedEvidenceIds.includes(m.id))
      .sort((a, b) => b.preview.length - a.preview.length);
    for (const material of optional) {
      if (estimate() <= policy.maxInputTokens) break;
      if (material.preview) {
        material.preview = "";
        material.previewTruncated = true;
        omittedPreviewIds.push(material.id);
      }
    }
    while (estimate() > policy.maxInputTokens && input.reviewSources?.length) {
      input.reviewSources.pop();
      input.omittedReviewSources = (input.omittedReviewSources ?? 0) + 1;
    }
    if (estimate() > policy.maxInputTokens)
      throw new Error("Context budget cannot fit protected goals and evidence");
    return {
      input,
      protectedText,
      estimatedTokens: estimate(),
      estimateKind: "domain-utf8-byte-estimate",
      omittedPreviewIds,
      mode: policy.mode,
    };
  }
  restoreEvidence(ref: EvidenceRef, maxTokens: number): Promise<RestoreResult> {
    return restoreEvidence(this.pool, this.store, this.id, ref, maxTokens);
  }
}
