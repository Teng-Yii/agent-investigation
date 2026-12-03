import type { WireBalance } from "./workbench/types.js";
import { SegmentedBar } from "./shared/viz.js";
export function BudgetPanel({
  budget,
  real = false,
}: {
  budget: WireBalance;
  real?: boolean;
}) {
  return (
    <section aria-label="费用账本" className="budget">
      <div>
        <span>{real ? "已记账上界" : "已结算"}</span>
        <strong>{budget.settled.units}</strong>
      </div>
      <div>
        <span>调用中预留</span>
        <strong>{budget.reserved.units}</strong>
      </div>
      <div>
        <span>未知费用保留</span>
        <strong data-testid="unknown-cost">{budget.unknown.units}</strong>
      </div>
      <div>
        <span>可继续调用</span>
        <strong>{budget.available.units}</strong>
      </div>
      <SegmentedBar
        className="budget-meter"
        label="调查额度构成"
        segments={[
          [
            "settled",
            real ? "已记账上界" : "已结算",
            budget.settled,
            "var(--ledger-settled)",
          ],
          ["reserved", "调用中预留", budget.reserved, "var(--ledger-reserved)"],
          [
            "unknown",
            "未知费用保留",
            budget.unknown,
            "var(--ledger-unknown)",
            true,
          ],
          [
            "closing",
            "收尾预留",
            budget.closingReserve,
            "var(--ledger-closing)",
          ],
          ["available", "可继续调用", budget.available, "var(--ledger-track)"],
        ].map(([key, label, money, color, hatched]) => ({
          key: key as string,
          label: label as string,
          value: Number((money as WireBalance["settled"]).units),
          display: (money as WireBalance["settled"]).units,
          color: color as string,
          hatched: Boolean(hatched),
        }))}
      />
      <p>
        {real ? "官方高峰价上界，非已核验账单" : "模拟价格"}，单位为微元（10⁻⁶
        元）。收尾预留 {budget.closingReserve.units}
        ；未知费用不会记作零。
      </p>
    </section>
  );
}
