import { reviewDirections, reviewRelationErrors } from "./relations.js";
import { reportStructureErrors } from "./contract.js";
import type {
  Report,
  Scope,
  ValidationResult,
  Material,
} from "../investigation/types.js";
import type { MaterialStore } from "../materials/store.js";
import { scopeReady } from "../investigation/scope.js";
export { scopeReady } from "../investigation/scope.js";
export function compatibleScope(a: Scope, b: Scope): boolean {
  return (
    scopeReady(a) &&
    scopeReady(b) &&
    a.project === b.project &&
    a.environment === b.environment &&
    a.version === b.version &&
    Date.parse(a.timeStart) <= Date.parse(b.timeEnd) &&
    Date.parse(b.timeStart) <= Date.parse(a.timeEnd)
  );
}
export function compatibleMaterial(m: Material, scope: Scope): boolean {
  return m.kind === "code"
    ? scopeReady(scope) &&
        m.scope.project === scope.project &&
        m.scope.version === scope.version
    : compatibleScope(m.scope, scope);
}
export function reportShape(value: unknown): value is Report {
  return reportStructureErrors(value, "aggregate").length === 0;
}
export async function validateReport(
  report: unknown,
  scope: Scope,
  materials: MaterialStore,
  allowed?: string[],
): Promise<
  ValidationResult & {
    onlyReviewRelationErrors?: true;
    reviewEvidenceErrors?: true;
  }
> {
  const errors: string[] = [];
  if (!reportShape(report))
    return { valid: false, errors: reportStructureErrors(report, "aggregate") };
  if (!scopeReady(scope)) errors.push("Incomplete investigation scope");
  if (
    report.facts.length + report.hypotheses.length === 0 &&
    report.missing.length === 0 &&
    !report.hypothesisReviews?.length
  )
    errors.push("Report must contain evidence or explicit gaps");
  for (const claim of [
    ...report.facts,
    ...report.hypotheses,
    ...(report.hypothesisReviews ?? []).map((r) => ({
      evidence: reviewDirections.flatMap((k) => r[k] ?? []).map((q) => q.ref),
    })),
  ])
    for (const ref of claim.evidence) {
      try {
        if (!ref || typeof ref.materialId !== "string")
          throw new Error("Malformed reference");
        if (allowed && !allowed.includes(ref.materialId))
          throw new Error("Evidence outside selected materials");
        const m = await materials.get(ref.materialId);
        if (!compatibleMaterial(m, scope))
          throw new Error("Evidence environment/version/time mismatch");
        await materials.readEvidence(ref);
      } catch (error) {
        errors.push(
          error instanceof Error ? error.message : "Invalid reference",
        );
      }
    }
  if (errors.length) return { valid: false, errors };
  for (const r of report.hypothesisReviews ?? []) {
    if (r.verdict === "supported" && !r.support.length)
      errors.push("Supported review needs a supporting quotation");
    if (r.verdict === "contradicted" && !r.against.length)
      errors.push("Contradicted review needs a counter quotation");
    for (const q of reviewDirections.flatMap((k) => r[k] ?? []))
      try {
        if (
          q.materialKind &&
          (await materials.get(q.ref.materialId)).kind !== q.materialKind
        )
          errors.push("Review material kind mismatch");
        if (!(await materials.readEvidence(q.ref)).includes(q.quote))
          errors.push("Review quote not found in cited lines");
      } catch {
        errors.push("Review quote source invalid");
      }
  }
  const relations = reviewRelationErrors(report);
  if (!errors.length && relations.length)
    return { valid: false, errors: relations, onlyReviewRelationErrors: true };
  errors.push(...relations);
  return errors.length
    ? { valid: false, errors, reviewEvidenceErrors: true }
    : { valid: true, errors };
}
