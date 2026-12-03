import type { InvestigationResult } from "../../investigation/types.js";

export function displayAmount(units: string): string {
  const n = BigInt(units);
  return `${n / 1000000n}.${(n % 1000000n).toString().padStart(6, "0")}`.replace(
    /\.?0+$/,
    "",
  );
}

export function reportOverview(result: InvestigationResult): string {
  if (["running", "queued"].includes(result.status))
    return "调查进行中，尚无最终结果";
  if (result.report.failures?.length) return "调查未完整完成，部分环节执行失败";
  if (["failed", "cancelled", "paused_budget"].includes(result.status))
    return "调查已停止，请先核对执行状态";
  if (result.report.inquiry?.state === "reviewed")
    return "交叉评议已完成，判断仍需人工核实";
  if (result.status === "completed") return "分析已完成，结论仍需人工核实";
  return "调查仍有未解决项，暂不能确认根因";
}
