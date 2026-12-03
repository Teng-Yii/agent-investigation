import type { BillingSummary } from "../../budget/report.js";
import { displayAmount } from "../shared/report-summary.js";
import type { RunDetail } from "./api.js";

const basisLabel: Record<string, string> = {
  fixed: "固定单价",
  peak: "高峰价",
  "off-peak": "空闲价",
  "upper-bound": "按上界核算",
  unavailable: "计价依据缺失",
  manual: "人工核销",
};
const statusLabels: Record<string, string> = {
  settled: "已结算",
  reserved: "已预留",
  unknown: "待核对",
  released: "已释放",
};
const number = (value: number) => value.toLocaleString("zh-CN");
type BillingRun = Pick<
  RunDetail,
  "budgetIsSynthetic" | "billingBasis" | "cost"
> & { billing?: BillingSummary };

export function BillingPanel({
  run,
  detailed = false,
}: {
  run: BillingRun;
  detailed?: boolean;
}) {
  const b = run.billing;
  if (!b) {
    if (!run.cost) return null;
    const label = run.budgetIsSynthetic
      ? "累计模拟记账"
      : run.billingBasis === "peak-price-upper-bound"
        ? "累计费用上界（按高峰价记账）"
        : "调查累计记账";
    return (
      <p className="run-cost">
        {label}：{displayAmount(run.cost.settled)}{" "}
        {run.cost.currency === "CNY" ? "元" : run.cost.currency} · 预留{" "}
        {displayAmount(run.cost.reserved)} · 未知费用保留{" "}
        {displayAmount(run.cost.unknown)}
      </p>
    );
  }
  const money = (units: string) => displayAmount(units) + " " + b.currency;
  const totals = [
    { title: "本轮", value: b.current },
    { title: "调查累计", value: b.total },
  ];
  return (
    <section aria-label="调查费用" className="investigation-billing">
      <h3>{run.budgetIsSynthetic ? "模拟记账" : "调查费用"}</h3>
      <div className="billing-summary">
        {totals.map(({ title, value }) => (
          <div key={title}>
            <span>{title}</span>
            <strong>{money(value.settled)}</strong>
            <small>
              {number(value.calls)} 次模型调用
              {value.upperBoundCalls > 0
                ? ` · ${number(value.upperBoundCalls)} 次按上界核算`
                : ""}
            </small>
          </div>
        ))}
      </div>
      <p className="billing-note">
        已预留 {money(b.total.reserved)} · 待核对 {money(b.total.unknown)}
        {(b.total.upperBound !== b.total.settled ||
          b.total.upperBoundCalls > 0) &&
          ` · 已结算用量的价格上界 ${money(b.total.upperBound)}`}
        {b.total.missingUsageCalls > 0 &&
          ` · ${number(b.total.missingUsageCalls)} 次缺少用量`}
      </p>
      {detailed && (
        <details className="billing-details">
          <summary>查看 token 与逐笔费用明细</summary>
          <p className="helper">
            按当前调查的全部轮次汇总。原币 {b.currency}。
            {b.attempts.some((a) => a.revision === null) &&
              "部分历史调用缺少轮次信息，仅计入调查累计。"}
          </p>
          <dl className="token-breakdown">
            {[
              ["未缓存输入", b.total.tokens.input],
              ["缓存读取", b.total.tokens.cacheRead],
              ["缓存写入", b.total.tokens.cacheWrite],
              ["输出", b.total.tokens.output],
              ["其中推理", b.total.tokens.reasoning],
            ].map(([label, count]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{number(Number(count))}</dd>
              </div>
            ))}
          </dl>
          {b.attempts.length === 0 && <p>尚无模型调用记录。</p>}
          <ol className="billing-attempts">
            {b.attempts.map((attempt) => (
              <li key={attempt.id}>
                <div className="bill-item-heading">
                  <strong>{attempt.model || "模型未记录"}</strong>
                  <span>{statusLabels[attempt.status] || attempt.status}</span>
                </div>
                <p>
                  {attempt.revision === null
                    ? "历史轮次未记录"
                    : `第 ${attempt.revision} 轮`}{" "}
                  · {attempt.provider || "供应商未记录"} ·{" "}
                  {new Date(attempt.at).toLocaleString("zh-CN", {
                    timeZone: "Asia/Shanghai",
                    hour12: false,
                  })}
                  （北京）
                </p>
                <p>
                  {basisLabel[attempt.basis] || attempt.basis} ·{" "}
                  {attempt.amount === null
                    ? attempt.status === "released"
                      ? "预留已释放"
                      : attempt.status === "unknown"
                        ? "待核对 " + money(attempt.maximum)
                        : "预留 " + money(attempt.maximum)
                    : money(attempt.amount)}
                  {attempt.upperBound !== null &&
                    " · 上界 " + money(attempt.upperBound)}
                </p>
                {attempt.usage ? (
                  <p>
                    用量 · 未缓存输入 {number(attempt.usage.inputTokens)} ·
                    缓存读 {number(attempt.usage.cacheReadTokens ?? 0)} · 缓存写{" "}
                    {number(attempt.usage.cacheWriteTokens ?? 0)}
                    {attempt.usage.cacheWrite1hTokens !== undefined &&
                      `（其中 1 小时缓存 ${number(attempt.usage.cacheWrite1hTokens)}）`}{" "}
                    · 输出 {number(attempt.usage.outputTokens)}
                    {attempt.usage.reasoningTokens !== undefined &&
                      `（含推理 ${number(attempt.usage.reasoningTokens)}）`}
                  </p>
                ) : (
                  <p>用量未记录</p>
                )}
                {attempt.rates && (
                  <p>
                    每百万 token 单价（{b.currency}）· 未缓存输入{" "}
                    {displayAmount(attempt.rates.inputRate)} · 缓存读{" "}
                    {displayAmount(attempt.rates.cacheReadRate)} · 缓存写{" "}
                    {displayAmount(attempt.rates.cacheWriteRate)} · 输出{" "}
                    {displayAmount(attempt.rates.outputRate)}
                    {attempt.rates.cacheWrite1hRate !== undefined &&
                      ` · 1 小时缓存写 ${displayAmount(attempt.rates.cacheWrite1hRate)}`}
                  </p>
                )}
                {attempt.inputTierThrough !== undefined && (
                  <p>
                    适用价格档位 · 输入不超过 {number(attempt.inputTierThrough)}{" "}
                    token
                  </p>
                )}
                {attempt.priceVersion && (
                  <p>价格版本 · {attempt.priceVersion}</p>
                )}
                {attempt.priceSource && (
                  <p className="price-source">来源 · {attempt.priceSource}</p>
                )}
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}
