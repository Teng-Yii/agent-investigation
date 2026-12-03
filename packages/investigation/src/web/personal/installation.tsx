import type { WorkspaceData } from "./api.js";
import { displayAmount } from "../shared/report-summary.js";

export function Installation({ workspace }: { workspace: WorkspaceData }) {
  const config = workspace.installation,
    catalog = workspace.modelCatalog;
  if (!config || !catalog) return null;
  return (
    <section className="installation">
      <h3>安装配置</h3>
      <p>
        在服务主机的 <code>{config.configPath}</code>{" "}
        设置默认模型、端点与预算，凭据通过环境变量提供。
      </p>
      {catalog.routes.map((route) => {
        const detail = config.routes.find((r) => r.id === route.id);
        return (
          <details key={route.id} className="install-route">
            <summary>
              {route.label}
              {route.id === catalog.defaultId && "（默认）"} ·{" "}
              {route.available ? "可用" : "暂不可用"}
            </summary>
            <dl>
              <dt>供应商 / 模型</dt>
              <dd>
                {route.provider} / {route.model}
              </dd>
              <dt>协议</dt>
              <dd>{route.protocol}</dd>
              {detail?.baseUrl && (
                <>
                  <dt>端点</dt>
                  <dd>{detail.baseUrl}</dd>
                </>
              )}
              {detail && (
                <>
                  <dt>凭据引用</dt>
                  <dd>
                    {detail.credentialEnv} ·{" "}
                    {detail.credentialReady ? "已配置" : "待配置"}
                  </dd>
                  <dt>连通记录</dt>
                  <dd>
                    {detail.lastVerifiedAt
                      ? "此端点最近成功调用 · " +
                        new Date(detail.lastVerifiedAt).toLocaleString(
                          "zh-CN",
                          { timeZone: "Asia/Shanghai", hour12: false },
                        ) +
                        "（北京）"
                      : "暂无成功调用记录"}
                  </dd>
                </>
              )}
              {detail?.priceVersion && (
                <>
                  <dt>价格版本</dt>
                  <dd>
                    {detail.priceVersion} · {route.currency}
                  </dd>
                </>
              )}
              {detail?.priceSource && (
                <>
                  <dt>价格来源</dt>
                  <dd>{detail.priceSource}</dd>
                </>
              )}
              {route.reason && (
                <>
                  <dt>状态说明</dt>
                  <dd>{route.reason}</dd>
                </>
              )}
            </dl>
          </details>
        );
      })}
      <h4>共享预算上限</h4>
      {config.budgets.length ? (
        <ul>
          {config.budgets.map((b) => (
            <li key={b.currency}>
              <strong>{b.currency}</strong> · 总额 {displayAmount(b.totalUnits)}{" "}
              · 单次调查 {displayAmount(b.runUnits)} · 最多 {b.maxCalls} 次调用
            </li>
          ))}
        </ul>
      ) : (
        <p>请在配置文件中添加调查预算。</p>
      )}
    </section>
  );
}
