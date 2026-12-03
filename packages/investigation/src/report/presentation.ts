import {
  validationIssues,
  validationResult,
  issueErrors,
  type ValidationIssue,
} from "./issues.js";
import { reviewRelationErrors, reviewDirections } from "./relations.js";
import { reportStructureErrors } from "./contract.js";
import { validateReport } from "./validate.js";
import type { MaterialStore } from "../materials/store.js";
import { isDeepStrictEqual } from "node:util";
import type { Report, Scope } from "../investigation/types.js";
export const OUTPUT_CONTRACT = "zh-CN-v1";
const labels: Record<string, keyof Scope> = {
  项目: "project",
  环境: "environment",
  版本: "version",
  开始时间: "timeStart",
  结束时间: "timeEnd",
  修订号: "revision",
  project: "project",
  environment: "environment",
  version: "version",
  timestart: "timeStart",
  timeend: "timeEnd",
  revision: "revision",
};
const quotePairs = [
  ['"', '"'],
  ["'", "'"],
  ["“", "”"],
  ["‘", "’"],
  ["「", "」"],
  ["『", "』"],
] as const;
/** Quotation marks alone grant no prose-language exemption: the literal must occur in this claim's cited lines. */
function withoutVerifiedQuotations(
  text: string,
  lines: readonly string[],
): string {
  for (const [open, close] of quotePairs)
    text = text.replace(
      new RegExp(open + "([^" + close + "\\n]+)" + close, "g"),
      (whole, literal: string) =>
        literal.length >= 8 && lines.some((line) => line.includes(literal))
          ? " "
          : whole,
    );
  return text;
}
function isScopeValue(prefix: string): boolean {
  return /(项目|环境|版本|开始时间|结束时间|修订号|project|environment|version|timeStart|timeEnd|revision)\s*(?:标识)?\s*(?:[:：=]|为|是|\bis\b)?\s*$/i.test(
    prefix,
  );
}
export const INFERENCE_BOUNDARY_INSTRUCTION =
  "特定配置或变更未生效，只能否定依赖该前提的特定解释，不能据此排除整个等待现象或断言它不是主因。反证须区分削弱解释与排除原因；其他等待机制仍需独立运行时证据。";
/** Keep negation local to a clause; a later affirmative clause is checked independently. */
function assertionClauses(text: string): string[] {
  return text
    .split(/[。；;，,\n]|但是|然而|不过|但|却|而(?!非)/)
    .map((x) => x.trim())
    .filter(
      (clause) =>
        !/^(?:(?:因此|所以|故|也|亦|更|并且?|同时)\s*)*不能(?:(?:仅凭|仅根据|根据)[^。；，,]{0,100}?(?:确认|断言|证明|认定|推断)|(?:确认|断言|证明|认定|推断|把|将))/.test(
          clause,
        ),
    );
}
/** Only a configuration-only condition followed by a categorical waiting conclusion is covered.
 * Separate/mixed conditions and explicitly narrowed explanations require other evidence review.
 */
function configurationOverreach(text: string): boolean {
  return text.split(/[。；\n]/).some((sentence) => {
    const clauses = sentence.split(/[，,]/).map((x) => x.trim());
    return clauses.some((conclusion, i) => {
      const premise = clauses[i - 1] ?? "";
      if (
        !/^(?:若|如果|只要|一旦)[^，,]{0,160}(?:配置|参数|生效值|池上限|池容量)/.test(
          premise,
        ) ||
        /且|并且|同时|或/.test(premise)
      )
        return false;
      return /^(?:则|那么|就|因此|所以)(?:(?:(?:可以|能够|足以|可|能)(?:据此)?)?排除(?:整个|一般的)?(?:连接池|连接获取|排队)?等待(?:假设)?|(?:整个|一般的)?(?:连接池|连接获取|排队)?等待(?:假设)?(?:的前提)?(?:不成立|不是主因|不存在|不可能))(?:了)?$/.test(
        conclusion,
      );
    });
  });
}
/** A numeric difference is not an observed duration. Only a cited residual observation may name one.
 * This conservative check covers explicit residual assertions, not general semantic entailment.
 */
function unsupportedResidual(text: string, cited: readonly string[]): boolean {
  const duration =
    /((?:未归因|未覆盖|剩余)耗时)\s*(?:为|是|[=:：])?\s*(\d+(?:\.\d+)?)\s*(?:ms|毫秒)/g;
  // Accept direct, affirmative residual observations only, not numbers in disclaimers.
  const observed = new Set(
    cited.flatMap((line) => {
      const match = new RegExp("^\\s*" + duration.source + "[。.]?\\s*$").exec(
        line,
      );
      return match ? [match[1] + ":" + match[2]] : [];
    }),
  );
  for (const clause of assertionClauses(text)) {
    const values = [...clause.matchAll(duration)];
    if (values.some((m) => !observed.has(m[1] + ":" + m[2]))) return true;
    // Vague references to a computed remainder have no directly bound observation.
    if (
      /(?:这|该)(?:部分|段)耗时未(?:被)?归因|(?:差额|差值|相差)[^。；]{0,100}未(?:被)?归因/.test(
        clause,
      )
    )
      return true;
  }
  return false;
}
function presentationClaims(
  report: Report,
): (Report["facts"][number] & { path?: string })[] {
  const reviews = report.hypothesisReviews ?? [];
  return [
    ...report.facts,
    ...report.hypotheses,
    ...(["conflicts", "missing", "nextChecks"] as const).flatMap((field) =>
      report[field].map((text, index) => ({
        text,
        evidence: [],
        path: `/${field}/${index}`,
      })),
    ),
    ...reviews.map((r, index) => ({
      text: r.nextCheck,
      evidence: [],
      path: `/hypothesisReviews/${index}/nextCheck`,
    })),
    ...reviews.flatMap((r, ri) =>
      reviewDirections.flatMap((k) =>
        (r[k] ?? []).flatMap((q, qi) =>
          q.reason
            ? [
                {
                  text: q.reason,
                  evidence: [q.ref],
                  path: `/hypothesisReviews/${ri}/${k}/${qi}/reason`,
                },
              ]
            : [],
        ),
      ),
    ),
  ];
}
/** Detect obvious prose-language violations and explicit current-scope assignments. Not a semantic entailment proof. */
export function presentationIssues(
  report: Report & { scope?: unknown },
  scope: Scope,
  verifiedLines: ReadonlyMap<Report["facts"][number], string[]> = new Map(),
  texts = presentationClaims(report),
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const errors = {
    add: (code: string) => issues.push({ code, message: code }),
  };
  if (Object.hasOwn(report, "scope") && !isDeepStrictEqual(report.scope, scope))
    errors.add("SCOPE_SNAPSHOT_MISMATCH");
  for (const claim of texts) {
    const text = claim.text;
    const path = report.facts.includes(claim)
      ? `/facts/${report.facts.indexOf(claim)}/text`
      : report.hypotheses.includes(claim)
        ? `/hypotheses/${report.hypotheses.indexOf(claim)}/text`
        : claim.path;
    if (unsupportedResidual(text, verifiedLines.get(claim) ?? []))
      issues.push({
        code: "TIMING_RESIDUAL_WITHOUT_EVIDENCE",
        path,
        message:
          "核对本条肯定断言：数字差值不等于独立剩余耗时；只保留数值比较，或引用直接计量证据。否定限制不能抵消另一句肯定断言。",
      });
    if (configurationOverreach(text))
      issues.push({
        code: "CONFIG_PREMISE_OVERGENERALIZATION",
        path,
        message: INFERENCE_BOUNDARY_INSTRUCTION,
      });
    let languageText = text;
    for (const line of verifiedLines.get(claim) ?? []) {
      if (line.length >= 8) languageText = languageText.split(line).join(" ");
    }
    languageText = withoutVerifiedQuotations(
      languageText,
      verifiedLines.get(claim) ?? [],
    );
    const withoutCode = languageText.replace(/```[\s\S]*?```|`[^`]*`/g, " ");
    const prose = withoutCode;
    if (
      text.trim() &&
      (!/\p{Script=Han}/u.test(text) ||
        /[A-Za-z]{2,}(?:\s+[A-Za-z]{2,}){3,}/.test(prose))
    ) {
      issues.push({
        code: "NON_CHINESE_PROSE",
        path,
        message: claim.evidence.length
          ? "解释须用简体中文；英文引文仅限本条引用可核对的原文，其余中文转述"
          : "无引用绑定，英文句子须中文转述；需保留原文时放入带本条有效引用的事实或假设，不凭引号豁免",
      });
    }
    let scopeProse = text;
    for (const line of verifiedLines.get(claim) ?? []) {
      for (const [open, close] of [...quotePairs, ["`", "`"]]) {
        scopeProse = scopeProse.replaceAll(
          open + line + close,
          (quoted, offset: number, whole: string) => {
            return isScopeValue(whole.slice(0, offset)) ? quoted : " ";
          },
        );
      }
    }
    const scopeText = scopeProse
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/`([^`]+)`/g, (_, code, offset: number, whole: string) =>
        /^[\p{L}\p{N}_.:/@+-]+$/u.test(code) ||
        isScopeValue(whole.slice(0, offset))
          ? JSON.stringify(code)
          : " ",
      );
    const assignments = scopeText.matchAll(
      /(项目|环境|版本|开始时间|结束时间|修订号|project|environment|version|timeStart|timeEnd|revision)\s*(?:(?:标识)?\s*(?:[:：=]|为|是|\bis\b)\s*|\s+)(?:["'“‘「『]([^"'”’」』\n]+)["'”’」』]|([^\s,，;；。()[\]{}]+))/gi,
    );
    for (const m of assignments) {
      const prefix = scopeText.slice(
        Math.max(
          scopeText.lastIndexOf("。", m.index),
          scopeText.lastIndexOf(";", m.index),
          scopeText.lastIndexOf("；", m.index),
          scopeText.lastIndexOf("\n", m.index),
        ) + 1,
        m.index,
      );
      if (
        !/(?:本次|当前|目标|调查范围|\bscope\b|\bcurrent\b|\btarget\b)/i.test(
          prefix,
        )
      )
        continue;
      const currentMarkers = [
        ...prefix.matchAll(
          /(?:本次|当前|目标|调查范围|\bscope\b|\bcurrent\b|\btarget\b)/gi,
        ),
      ];
      if (
        /(?:历史|材料|日志|原文|旧版本|对照)/.test(
          prefix.slice(currentMarkers.at(-1)?.index ?? 0),
        )
      )
        continue;
      const field = labels[m[1].toLowerCase()],
        value = (m[2] ?? m[3]).trim();
      // In “验收环境 pilot-v103”, the adjacent noun names the environment;
      // the following token is a version. Explicit assignments never take this path.
      const aliases: Record<string, string> = {
        验收: "acceptance",
        测试: "test",
        生产: "production",
        开发: "development",
      };
      const naturalEnvironment =
        field === "environment" &&
        /^环境\s+/.test(m[0]) &&
        !/^环境\s*(?:[:：=]|为|是|is\b)/i.test(m[0])
          ? Object.keys(aliases).find((name) =>
              scopeText.slice(0, m.index).endsWith(name),
            )
          : undefined;
      if (naturalEnvironment) {
        if (aliases[naturalEnvironment] !== scope.environment)
          errors.add("SCOPE_ENVIRONMENT_MISMATCH");
        if (value !== scope.version) errors.add("SCOPE_VERSION_MISMATCH");
        continue;
      }
      if (value !== String(scope[field]))
        errors.add("SCOPE_" + field.toUpperCase() + "_MISMATCH");
    }
  }
  return issues;
}
export function presentationErrors(
  ...args: Parameters<typeof presentationIssues>
): string[] {
  return issueErrors(presentationIssues(...args));
}
export function reportOutputInstruction(scope: Scope): string {
  return `报告输出契约 ${OUTPUT_CONTRACT}：工具执行结束后，最终消息只写一个符合本轮输出契约的 JSON 对象。解释、对照和后续动作写入相应字段，JSON 前后不要加摘要、Markdown 表格或代码围栏。首次提到请求号、trace 等标识时，用普通语言说明哪个对应待查请求、哪个用于对照，并保留原编号供读者查原文。比较多个记录时，在该条 evidence 中分别绑定双方的标识行和计量行。没有待证假设时输出空数组，勿生成空白假设。${INFERENCE_BOUNDARY_INSTRUCTION}conflicts、missing、nextChecks没有引用绑定，英文引文应中文转述；原文仅放入带有效引用的事实或假设。所有 facts.text、hypotheses.text、conflicts、missing、nextChecks 的解释性文字使用简体中文。代码、路径、模型名和证据原文可以原样引用，但英文证据不决定报告语言。不要另写范围概述或把范围元数据当作材料观察；范围栏由后端生成。若必须提及当前范围，逐字段原样使用：项目标识=${JSON.stringify(scope.project)}；环境标识=${JSON.stringify(scope.environment)}；版本标识=${JSON.stringify(scope.version)}；开始时间=${JSON.stringify(scope.timeStart)}；结束时间=${JSON.stringify(scope.timeEnd)}；修订号=${scope.revision}。这些是用户选择的调查范围，不等于已验证实际部署；不得交换项目与环境，不得把 version 与 revision 混为一谈。材料中的不同版本/环境可以引用并明确说明冲突。`;
}

export async function validateGeneratedReport(
  report: unknown,
  scope: Scope,
  store: MaterialStore,
  allowed?: string[],
  requireClassifiedReviews = false,
) {
  const structure = reportStructureErrors(report);
  if (structure.length)
    return validationResult(validationIssues(structure, "REPORT_STRUCTURE"));
  const relations = reviewRelationErrors(
    report as Report,
    requireClassifiedReviews,
  );
  if (relations.length)
    return validationResult(validationIssues(relations, "EVIDENCE_RELATION"));
  const source = await validateReport(report, scope, store, allowed);
  if (!source.valid)
    return validationResult(
      validationIssues(source.errors, "SOURCE_VALIDATION"),
    );
  const issues = await evidencePresentationIssues(
    report as Report,
    scope,
    store,
  );
  return validationResult(issues);
}

/** Called only after source validation. Only the claim's own cited, current lines
 * may be removed from prose and scope detection; surrounding assertions are still checked. */
export async function evidencePresentationIssues(
  report: Report,
  scope: Scope,
  store: MaterialStore,
): Promise<ValidationIssue[]> {
  const lines = new Map<Report["facts"][number], string[]>();
  const claims = presentationClaims(report);
  for (const claim of claims) {
    const cited: string[] = [];
    for (const ref of claim.evidence)
      cited.push(
        ...(await store.readEvidence(ref))
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    lines.set(
      claim,
      cited.sort((a, b) => b.length - a.length),
    );
  }
  return presentationIssues(report, scope, lines, claims);
}
