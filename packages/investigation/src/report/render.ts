import { reviewDirections, reviewDirectionLabels } from "./relations.js";
import type { Report, InvestigationResult } from "../investigation/types.js";
export function partialReport(reason: string): Report {
  return {
    facts: [],
    hypotheses: [],
    conflicts: [],
    missing: [reason],
    nextChecks: ["补充材料或调整预算后重新调查"],
  };
}
export function renderReport(
  result: InvestigationResult,
  billingBasis: string | undefined = result.billingBasis,
): string {
  const r = result.report;
  return [
    `调查状态：${result.status}`,
    ...(r.failures?.length
      ? [
          "执行失败（与证据不足分开记录）",
          ...r.failures.flatMap((f) => [
            `- ${f.role} · ${f.stage} · ${f.repairAttempted ? "已尝试修正" : "未尝试修正"}${f.taskId ? " · 任务 " + f.taskId : ""}`,
            ...f.issues.map(
              (i) => `  ${i.code}${i.path ? " " + i.path : ""}：${i.message}`,
            ),
          ]),
        ]
      : []),
    ...(result.scope
      ? [
          "调查范围（用户选择，不等于实际部署已验证）",
          `项目：${result.scope.project}`,
          `环境：${result.scope.environment}`,
          `版本：${result.scope.version}`,
          `时间窗：${result.scope.timeStart} 至 ${result.scope.timeEnd}`,
          `范围修订：${result.scope.revision}`,
        ]
      : []),
    "",
    "材料观察（引用可核对，逐句支持度尚未审核）",
    ...r.facts.map(
      (c) =>
        `- ${c.origin ? `[${c.origin.role}局部材料：${c.origin.materials.join("、")}] ` : ""}${c.text}`,
    ),
    "",
    "待验证假设",
    ...r.hypotheses.map(
      (c) =>
        `- ${c.origin ? `[${c.origin.role}局部材料：${c.origin.materials.join("、")}] ` : ""}${c.text}${c.reviewNote ? `（${c.reviewNote}）` : ""}`,
    ),
    "",
    ...(r.inquiry
      ? [
          "假设交叉评议（模型建议，未人工核实）",
          `问题：${r.inquiry.goal}`,
          r.inquiry.note,
          `未进入本轮评议：${r.inquiry.omittedTargets}`,
          ...r.inquiry.targets.flatMap((t) => {
            const v = r.hypothesisReviews?.find((x) => x.targetId === t.id);
            return [
              `- ${t.id} ${t.text}`,
              `  状态：${v?.verdict ?? "未覆盖"}`,
              `  下一验证：${v?.nextCheck ?? "待核查"}`,
              ...(v
                ? [
                    ...reviewDirections.flatMap((k) =>
                      (v[k] ?? []).map(
                        (q) =>
                          `  ${reviewDirectionLabels[k]}：${q.quote}${q.reason ? "；关系说明：" + q.reason : "；历史记录未提供分类说明，需人工核对"}`,
                      ),
                    ),
                  ]
                : []),
            ];
          }),
        ]
      : []),
    "角色局部核查记录（不代表全局缺失）",
    ...(r.localNotes?.flatMap((n) => [
      `- ${n.role} 分配材料：${n.materials.join("、")}`,
      ...(n.conflicts ?? []).map((s) => `  局部冲突（仅限该角色材料）：${s}`),
      ...n.missing.map((s) => `  待核查：${s}`),
      ...n.nextChecks.map((s) => `  建议：${s}`),
    ]) ?? []),
    "未采用的原始判断（不作为结论）",
    ...(r.withheld?.map((c) => `- 原话：${c.text}；未采用原因：${c.reason}`) ??
      []),
    "证据缺口",
    ...r.missing.map((s) => `- ${s}`),
    "",
    "历史线索（来自返回绑定，不等于被采用或证明本次结论）",
    ...(result.provenance?.globalMethods
      ? [
          `- 本轮返回 ${result.provenance.globalMethods.returned} 条全局方法，其中 ${result.provenance.globalMethods.usable} 条当前可用。`,
        ]
      : []),
    ...(result.provenance?.memories.map(
      (m) =>
        `- ${m.id} / r${m.revision} / ${m.usable ? "当前可用" : "已失效，不得复用"}`,
    ) ?? []),
    "工具记录（来自Session事件；收到返回不等于业务成功）",
    ...(result.provenance?.sessions.flatMap((s) =>
      s.available
        ? s.tools.map(
            (t) =>
              `- ${s.id}:${t.callSeq} → ${t.resultSeq ?? "未返回"} / ${t.tool} / ${t.state}`,
          )
        : [`- ${s.id}：记录不可读`],
    ) ?? []),
    result.provenance?.incomplete ? "依据记录不完整，不能据此断言未执行。" : "",
    "下一步",
    ...r.nextChecks.map((s) => `- ${s}`),
    "",
    `${billingBasis === "peak-price-upper-bound" ? "按高峰价及usage记账的费用上界（非实际扣款）" : "已结算"}：${result.cost.settled}；未知费用保留：${result.cost.unknown}（${result.cost.currency}，单位 10^-6）`,
  ].join("\n");
}
