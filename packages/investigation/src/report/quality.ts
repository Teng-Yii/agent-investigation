import type { Claim, Report, EvidenceRef } from "../investigation/types.js";
export interface WorkerReport {
  role: "code" | "log";
  materials: string[];
  report: Report;
}
export function mergeWorkerReports(workers: WorkerReport[]): Report {
  const claims = (key: "facts" | "hypotheses") =>
    workers.flatMap((w) =>
      w.report[key].map((c) => ({
        text: c.text,
        evidence: c.evidence,
        origin: { role: w.role, materials: [...w.materials] },
      })),
    );
  return {
    facts: claims("facts"),
    hypotheses: claims("hypotheses"),
    conflicts: [],
    missing: workers
      .filter((w) => w.report.missing.length || w.report.conflicts.length)
      .map(
        (w) =>
          `${w.role === "code" ? "代码" : "日志"}任务仍有局部待核查项；仅针对分配材料，不代表整个调查缺少该类材料，详见角色记录。`,
      ),
    nextChecks: workers.some((w) => w.report.nextChecks.length)
      ? [
          "对照各角色的分配材料核查局部建议；已由其他角色提供的材料无需重复收集。",
        ]
      : [],
    localNotes: workers.map((w) => ({
      role: w.role,
      materials: [...w.materials],
      missing: [...w.report.missing],
      conflicts: [...w.report.conflicts],
      nextChecks: [...w.report.nextChecks],
    })),
  };
}
/** Limited, auditable checks for observed failure patterns, NOT entailment scoring.
 * Does not rewrite or delete original judgments. Call only after reference validation. */
export async function reviewMaterialClaims(
  report: Report,
  read: (ref: EvidenceRef) => Promise<string>,
): Promise<Report> {
  const out: Report = {
    ...report,
    facts: [],
    hypotheses: [],
    missing: [...report.missing],
    withheld: [],
  };
  const cache = new Map<string, Promise<string>>();
  for (const section of ["facts", "hypotheses"] as const)
    for (const c of report[section]) {
      const prose = c.text.replace(
        /```[\s\S]*?```|`[^`]*`|"[^"\n]*"|“[^”]*”/g,
        " ",
      );
      const strong =
        /(?<![不未])(?:可以|足以|能够|能|已经|已)(?:据此)?排除|(?:因此|所以)[^。；\n]{0,100}(?:不涉及|不存在|不会发生)/.test(
          prose,
        );
      if (strong) {
        const sources = await Promise.all(
          c.evidence.map((ref) => {
            const key = JSON.stringify(ref);
            if (!cache.has(key)) cache.set(key, read(ref));
            return cache.get(key)!;
          }),
        );
        if (
          sources.some((s) =>
            /^\s*(?:[+-]\s*)?(?:\/\/|#|--|\/\*|\*)/m.test(s),
          ) ||
          /注释/.test(prose)
        ) {
          out.withheld!.push({
            ...c,
            originalSection: section,
            reason:
              "引用含注释或判断依赖注释，排除性结论尚需独立证据；保留原话，暂不采用。",
          });
          continue;
        }
      }
      if (
        section === "facts" &&
        /静态推断|结构性后果|(?:属于|这是|提出|作为)?假设[（(:：]|如果[^。\n]{1,200}(?:那么|可能|导致|会)/.test(
          prose,
        )
      )
        out.hypotheses.push({
          ...c,
          reviewNote: "原列为观察，但含显式推断或条件判断，已归入待验证假设。",
        });
      else out[section].push({ ...c });
    }
  if (out.withheld!.length)
    out.missing.push(
      "存在尚未采用的排除性判断，需要独立证据核实，详见未采用判断。",
    );
  if (!out.withheld!.length) delete out.withheld;
  return out;
}
/** The model cannot supply server-generated role/quality metadata. */
export function plainModelReport(report: Report): Report {
  const claims = (items: Claim[]) =>
    items.map((c) => ({ text: c.text, evidence: c.evidence }));
  return {
    facts: claims(report.facts),
    hypotheses: claims(report.hypotheses),
    conflicts: report.conflicts,
    missing: report.missing,
    nextChecks: report.nextChecks,
    ...(report.hypothesisReviews
      ? { hypothesisReviews: report.hypothesisReviews }
      : {}),
    ...(report.outputContract ? { outputContract: report.outputContract } : {}),
  };
}
