import type { Report, QuotedEvidence } from "../investigation/types.js";
export const REVIEW_RELATION_CONTRACT = "classified-v1" as const;
export function requiresClassifiedRelations(contract: unknown): boolean {
  return (
    contract === REVIEW_RELATION_CONTRACT ||
    contract === "compact-v1" ||
    contract === "compact-v2"
  );
}
export const reviewDirections = [
  "support",
  "against",
  "context",
  "limitations",
] as const;
export const sourceKindsByDirection: Record<
  (typeof reviewDirections)[number],
  readonly NonNullable<QuotedEvidence["sourceKind"]>[]
> = {
  support: ["observation"],
  against: ["observation"],
  context: ["hypothesis", "context", "premise"],
  limitations: ["limitation"],
};
export const reviewDirectionLabels = {
  support: "模型提出的支持引文",
  against: "模型提出的反证引文",
  context: "假设、背景或前提（非支持/反证）",
  limitations: "证据缺口（非反证）",
} as const;
/** Checks declared roles and internal consistency, not whether a quotation entails a claim. */
export function reviewRelationErrors(
  report: Report,
  requireClassification = false,
): string[] {
  const errors: string[] = [];
  for (const [reviewIndex, review] of (
    report.hypothesisReviews ?? []
  ).entries()) {
    for (const direction of reviewDirections)
      for (const [quoteIndex, q] of (review[direction] ?? []).entries()) {
        const path = `/hypothesisReviews/${reviewIndex}/${direction}/${quoteIndex}`;
        if (
          !requireClassification &&
          q.sourceKind === undefined &&
          q.reason === undefined
        )
          continue;
        const allowed = sourceKindsByDirection[direction];
        if (!q.sourceKind || !allowed.includes(q.sourceKind))
          errors.push(
            `${path}/sourceKind: 允许${allowed.join("/")}；premise/hypothesis/context放context，limitation放limitations；support/against只放observation。移动对应条目并保持引用，不改标签凑通过`,
          );
        if (typeof q.reason !== "string" || !q.reason.trim())
          errors.push(`${path}/reason: 需要简短中文关系说明，不改引用`);
      }
    const identity = (q: QuotedEvidence) =>
      JSON.stringify([q.ref.materialId, q.ref.revision, q.ref.hash, q.quote]);
    const classified =
      requireClassification ||
      reviewDirections.some((k) =>
        (review[k] ?? []).some(
          (q) => q.sourceKind !== undefined || q.reason !== undefined,
        ),
      );
    const support = new Set(review.support.map(identity));
    if (classified && review.against.some((q) => support.has(identity(q))))
      errors.push("Same quotation cannot support and contradict one target");
    if (
      requireClassification &&
      review.support.length &&
      review.against.length &&
      review.verdict !== "unresolved"
    )
      errors.push("Opposing evidence requires unresolved verdict");
  }
  return errors;
}
