export const activityLabels: Record<string, string> = {
  "scope.corrected": "更正故障范围",
  created: "登记故障",
  assigned: "转交负责人",
  "status.in_progress": "开始或重新处理",
  "status.verifying": "提交恢复验证",
  "status.resolved": "确认恢复",
  "status.closed": "关闭故障",
  "action.created": "添加行动",
  "action.completed": "完成行动",
  "material.uploaded": "添加材料",
  "source.collected": "采集证据快照",
  "retrospective.confirmed": "确认复盘",
  "knowledge.confirmed": "发布经验",
  "knowledge.retracted": "撤回经验",
  "investigation.created": "发起 Agent 调查",
  "investigation.continued": "补充证据并继续调查",
  "investigation.cancel_requested": "请求取消调查",
};
export function activityDetail(detail: Record<string, unknown>) {
  return [
    "title",
    "note",
    "result",
    "evidence",
    "source",
    "name",
    "question",
    "reason",
  ]
    .flatMap((key) =>
      typeof detail[key] === "string" ? [detail[key] as string] : [],
    )
    .join(" · ");
}
export function moneyUnits(value: string) {
  if (!/^\d{1,9}(\.\d{1,6})?$/.test(value))
    throw Error("额度请输入非负金额，最多六位小数");
  const [whole, fraction = ""] = value.split(".");
  return (
    BigInt(whole) * 1000000n +
    BigInt(fraction.padEnd(6, "0"))
  ).toString();
}
