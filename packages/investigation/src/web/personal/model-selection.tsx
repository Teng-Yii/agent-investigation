import type { Identity, ModelCatalog, WorkspaceData } from "./api.js";
import { moneyUnits } from "../team/presentation.js";

/** Managed installs bind budget accounts and limits server-side. Legacy explicit launches
 * still submit the values required by their existing API contract. */
export function startPolicy(
  identity: Pick<Identity, "modelEnabled" | "modelMode">,
  workspace: Pick<WorkspaceData, "modelCatalog" | "demoPeriod">,
  form: { routeId?: string; period?: string; budgetYuan?: string },
) {
  const catalog = workspace.modelCatalog;
  if (catalog) {
    const route = catalog.routes.find(
      (r) => r.id === (form.routeId || catalog.defaultId),
    );
    if (!route?.available || !identity.modelEnabled)
      throw Error(
        route?.reason || catalog.reason || "没有可用的调查模型，请联系安装者。",
      );
    return { routeId: route.id };
  }
  const demo = identity.modelMode === "demo";
  const period = demo ? workspace.demoPeriod : form.period?.trim();
  if (!period)
    throw Error(
      demo ? "当前账号缺少模拟预算周期。" : "请填写已有授权的真实预算周期。",
    );
  const budgetUnits = demo
    ? "1000000"
    : moneyUnits(form.budgetYuan?.trim() ?? "");
  if (BigInt(budgetUnits) <= 0n) throw Error("本次预算上限必须大于零。");
  return { period, budgetUnits };
}

export function RoutePicker({
  catalog,
  value,
  onChange,
  disabled,
  onSetup,
  installer,
}: {
  catalog: ModelCatalog;
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
  onSetup?: () => void;
  installer?: boolean;
}) {
  if (!catalog.routes.length)
    return (
      <EmptyModelSetup
        onSetup={onSetup}
        installer={installer}
        reason={catalog.reason}
      />
    );
  const selected = catalog.routes.find((r) => r.id === value);
  return (
    <div className="model-picker">
      <label className="field">
        调查模型
        <select
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        >
          {!selected && <option value="">选择可用模型</option>}
          {catalog.routes.map((route) => (
            <option key={route.id} value={route.id} disabled={!route.available}>
              {route.label}
              {route.id === catalog.defaultId ? "（默认）" : ""}
              {!route.available ? " · 暂不可用" : ""}
            </option>
          ))}
        </select>
      </label>
      {selected?.available && (
        <small>
          {selected.provider} · {selected.protocol} · {selected.currency} 计价
        </small>
      )}
      {(!selected?.available || catalog.reason) && (
        <p role="status" className="helper">
          {selected?.reason ||
            catalog.reason ||
            "请选择可用模型，或联系安装者检查配置。"}
        </p>
      )}
    </div>
  );
}

export function EmptyModelSetup({
  onSetup,
  installer,
  reason,
}: {
  onSetup?: () => void;
  installer?: boolean;
  reason?: string;
}) {
  return (
    <div className="model-empty">
      <div>
        <strong>尚无可用调查模型</strong>
        <p className="helper">
          {onSetup
            ? "可以先写问题、添加调查对象和资料。配置模型后即可开始调查。"
            : installer
              ? "请在工作台所在电脑配置模型，或按教程核对已有配置。"
              : "请联系工作台管理员配置模型。你可以先准备问题和资料。"}
        </p>
        {!onSetup && installer && reason && <p className="helper">{reason}</p>}
      </div>
      {onSetup ? (
        <button type="button" className="soft-button" onClick={onSetup}>
          配置模型
        </button>
      ) : (
        <a
          href="/tutorial/02-configuration.html"
          target="_blank"
          rel="noreferrer"
        >
          模型配置教程
        </a>
      )}
    </div>
  );
}
