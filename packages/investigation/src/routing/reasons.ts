export const routingReasons: Record<string, string> = {
  "staged-review-budget":
    "可并行读取证据；后续协调仍受实际剩余额度限制，估计包含三次请求",
  "cross-source-review": "利用已有材料做一次跨角色证据核对，局部缺口不阻止综合",
  "bounded-presentation-repair": "中文或范围表述不合格，最多一次同配置修正",
  "bounded-format-repair": "最多一次同配置格式修正，不伪称多模型升级",
  "sequential-budget-reuse":
    "固定协作图顺序执行，释放未使用预留后再检查下一任务",
  deadline: "总执行时限已到",
  "call-limit": "模型调用次数已耗尽",
  "reconcile-outcome": "调用结果或费用需要先核对",
  "missing-evidence": "缺少必要证据，升级模型不能补足事实",
  "no-qualified-model": "没有已核实可用的模型配置",
  "fixed-strategy": "固定对照策略不执行动态升级",
  "upgrade-limit": "同一任务只允许升级一次",
  "no-affordable-upgrade": "没有可负担且已核实的更高能力配置",
  "insufficient-budget": "可用额度不足以预留此次调用",
  "independent-evidence-sources": "代码与日志可独立调查，预算允许并行",
  "bounded-fanout": "预算只允许先由一个 Agent 调查",
  "single-task-sufficient": "当前任务不需要额外 Agent",
  "observable-output-failure": "结构或证据输出不合格，允许一次配置升级",
};
