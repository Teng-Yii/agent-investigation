import { isDeepStrictEqual } from "node:util";
import type { Report, ReviewTarget } from "../investigation/types.js";
import type { WorkerReport } from "./quality.js";
export function sameReviewTargets(
  a: ReviewTarget[] | undefined,
  b: ReviewTarget[] | undefined,
  includeKind: boolean,
): boolean {
  const bound = (items: ReviewTarget[] | undefined) =>
    items?.map(({ kind, ...target }) =>
      includeKind ? { ...target, kind } : target,
    );
  return isDeepStrictEqual(bound(a), bound(b));
}
export function reviewTargets(workers: WorkerReport[]) {
  const all = workers.flatMap((w) =>
    (w.report.hypotheses.length ? w.report.hypotheses : w.report.facts).map(
      (c, i) => ({
        id: `h_${w.role}_${i + 1}`,
        role: w.role,
        kind: w.report.hypotheses.length
          ? ("hypothesis" as const)
          : ("observation" as const),
        text: c.text,
        evidence: c.evidence,
      }),
    ),
  );
  const selected = workers.flatMap((w) =>
    all.filter((t) => t.role === w.role).slice(0, 3),
  );
  return { targets: selected, omitted: all.length - selected.length };
}
export function attachInquiry(
  base: Report,
  goal: string,
  revision: number,
  targets: ReviewTarget[],
  omitted: number,
  checked?: Report,
): Report {
  const reviews = checked?.hypothesisReviews ?? [];
  const valid =
    reviews.length > 0 &&
    new Set(reviews.map((r) => r.targetId)).size === reviews.length &&
    reviews.every((r) => targets.some((t) => t.id === r.targetId));
  const complete =
    valid && targets.every((t) => reviews.some((r) => r.targetId === t.id));
  return {
    ...base,
    hypothesisReviews: valid
      ? targets.map(
          (t) =>
            reviews.find((r) => r.targetId === t.id) ?? {
              targetId: t.id,
              verdict: "unresolved",
              support: [],
              against: [],
              nextCheck: "协调未覆盖此判断，需进一步核查",
            },
        )
      : [],
    inquiry: {
      goal,
      scopeRevision: revision,
      targets,
      omittedTargets: omitted,
      state: complete ? "reviewed" : "incomplete",
      note: complete
        ? "已完成模型交叉评议；引用匹配不等于语义支持或根因确认。"
        : "交叉评议未完整完成，保留原始角色成果和未解决问题。",
    },
    missing: [
      ...base.missing,
      ...(!complete
        ? ["跨角色假设/冲突评议尚未完整完成"]
        : reviews.some(
              (r) =>
                r.verdict === "unresolved" ||
                r.against.length ||
                r.limitations?.length,
            )
          ? ["跨角色评议仍有未核实判断或反证"]
          : []),
    ],
  };
}
