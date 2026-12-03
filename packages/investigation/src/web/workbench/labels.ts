import type { InvestigationDetail } from "./types.js";

export const statusLabels: Record<string, string> = {
  queued: "等待启动",
  running: "调查中",
  completed: "调查完成",
  partial: "部分报告",
  waiting_user: "等待补充",
  paused_budget: "费用待核对",
  failed: "调查失败",
  cancelled: "已取消",
};

export const taskStatusLabels: Record<string, string> = {
  succeeded: "已返回证据",
  running: "执行中",
  queued: "等待执行",
  invalidated: "范围已失效",
  failed: "未完成",
};

type Assessment = NonNullable<InvestigationDetail["assessment"]>;
export const executionLabels: Record<Assessment["execution"], string> = {
  finished: "已结束",
  running: "进行中",
  stopped: "已停止",
};
export const evidenceLabels: Record<Assessment["evidence"], string> = {
  "model-reviewed": "模型已评议，未人工核实",
  "needs-evidence": "仍需补证",
  unreviewed: "未审核",
};

export function memoryStatusLabel(status?: string) {
  return status === "confirmed"
    ? "已确认"
    : status === "retracted"
      ? "已撤回"
      : "待人工确认";
}

/** Investigation lifecycle shown as a track: where it is and how it stopped. */
export const investigationSteps = [
  { key: "queued", label: "等待启动" },
  { key: "running", label: "调查中" },
  { key: "result", label: "产出报告" },
];
export function investigationProgress(status: string): {
  current: string;
  tone: "default" | "waiting" | "stopped";
  note?: string;
} {
  if (status === "queued") return { current: "queued", tone: "default" };
  if (status === "running") return { current: "running", tone: "default" };
  if (status === "completed") return { current: "result", tone: "default" };
  if (status === "partial")
    return {
      current: "result",
      tone: "waiting",
      note: "部分报告：仍有缺口或冲突，见报告中的未完成原因。",
    };
  if (status === "waiting_user")
    return {
      current: "running",
      tone: "waiting",
      note: "等待补充：在下方“补充与更正”提交材料或更正范围后继续。",
    };
  if (status === "paused_budget")
    return {
      current: "running",
      tone: "waiting",
      note: "费用待核对：未知费用保留中，核对或增加额度后才能继续。",
    };
  return {
    current: "running",
    tone: "stopped",
    note:
      status === "cancelled" ? "调查已取消。" : "调查失败，未产出完整报告。",
  };
}
