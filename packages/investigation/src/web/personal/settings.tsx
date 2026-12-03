import { api } from "../team/client.js";
import { modelLabel, type Identity, type WorkspaceData } from "./api.js";
import { Installation } from "./installation.js";
import { EmptyModelSetup } from "./model-selection.js";
import type { Preferences } from "./composer.js";
import { field, Form, FormText, Modal, Submit } from "./primitives.js";

export function SettingsDialog({
  identity,
  workspace,
  preferences,
  onGlobalMemory,
  onPreferences,
  onClose,
  onLogout,
  onSetup,
}: {
  identity: Identity;
  workspace: WorkspaceData;
  preferences: Preferences;
  onGlobalMemory?: () => void;
  onPreferences: (preferences: Preferences) => void;
  onClose: () => void;
  onLogout: () => Promise<void>;
  onSetup?: () => void;
}) {
  return (
    <Modal title="设置" onClose={onClose}>
      {!identity.localPersonal && (
        <div className="setting">
          <div>
            <h3>当前账号</h3>
            <p>
              {identity.user.display_name} · {identity.user.username}
            </p>
          </div>
        </div>
      )}
      {workspace.modelCatalog ? (
        <>
          {workspace.modelCatalog.routes.length === 0 ? (
            <EmptyModelSetup
              onSetup={onSetup}
              installer={identity.user.is_admin}
              reason={workspace.modelCatalog.reason}
            />
          ) : (
            <div className="setting">
              <div>
                <h3>调查模型</h3>
                <p>
                  {workspace.modelCatalog.reason ||
                    "安装者已配置可选模型和账户预算。新调查可以选择模型，续查沿用原模型。"}
                </p>
              </div>
            </div>
          )}
          {identity.user.is_admin &&
            workspace.modelCatalog.routes.length > 0 && (
              <Installation workspace={workspace} />
            )}
        </>
      ) : (
        <div className="setting">
          <div>
            <h3>模型与费用</h3>
            <p>
              {identity.modelMode === "demo"
                ? "模拟模型用于验证流程。模拟记账不会产生真实费用。"
                : identity.modelMode === "real"
                  ? "新调查须使用服务端已授权的预算周期；续查沿用本调查的累计额度。"
                  : "没有可用模型。可以浏览已有历史和证据。"}
            </p>
          </div>
          <span className="setting-value">{modelLabel(identity)}</span>
        </div>
      )}
      {!workspace.modelCatalog && identity.modelMode === "real" && (
        <div className="scope-fields real-budget">
          <label className="field">
            已授权预算周期
            <input
              value={preferences.period}
              maxLength={80}
              onChange={(e) =>
                onPreferences({ ...preferences, period: e.target.value })
              }
            />
          </label>
          <label className="field">
            本次预算上限（元）
            <input
              inputMode="decimal"
              maxLength={16}
              value={preferences.budgetYuan}
              onChange={(e) =>
                onPreferences({ ...preferences, budgetYuan: e.target.value })
              }
            />
          </label>
        </div>
      )}
      <div className="setting">
        <div>
          <label className="opt-in">
            <input
              type="checkbox"
              checked={preferences.memoryEnabled}
              onChange={(e) =>
                onPreferences({
                  ...preferences,
                  memoryEnabled: e.target.checked,
                })
              }
            />
            允许查阅调查记忆
          </label>
          <p>
            允许查阅当前项目与环境中已确认的经验，以及你保存的全局记忆。使用时仍需核对当前证据。
          </p>
        </div>
      </div>
      {onGlobalMemory && (
        <div className="setting">
          <div>
            <h3>全局记忆</h3>
            <p>管理可在你的不同项目中使用的个人经验。</p>
          </div>
          <button className="soft-button" onClick={onGlobalMemory}>
            全局记忆
          </button>
        </div>
      )}
      <div className="setting">
        <div>
          <label className="opt-in">
            <input
              type="checkbox"
              checked={preferences.cooperationEnabled}
              onChange={(e) =>
                onPreferences({
                  ...preferences,
                  cooperationEnabled: e.target.checked,
                })
              }
            />
            允许多 Agent 协作
          </label>
          <p>
            主 Agent 可按需委派代码和日志分析，协作任务共用本调查的授权额度。
          </p>
        </div>
      </div>
      <div className="setting">
        <div>
          <h3>内容保存</h3>
          <p>
            已提交的问题、材料和报告保存在本工作台。草稿输入仅在当前页面保留。
          </p>
        </div>
      </div>
      {!identity.localPersonal && (
        <details className="password-settings">
          <summary>修改我的密码</summary>
          <Form
            onSubmit={async (data) => {
              await api("password", {
                current: field(data, "current"),
                password: field(data, "password"),
              });
              location.reload();
            }}
          >
            <FormText
              label="当前密码"
              name="current"
              type="password"
              autoComplete="current-password"
            />
            <FormText
              label="新密码"
              name="password"
              type="password"
              autoComplete="new-password"
            />
            <div className="modal-actions">
              <Submit>修改密码并退出</Submit>
            </div>
          </Form>
        </details>
      )}
      <div className="modal-actions">
        {!identity.localPersonal && (
          <Form onSubmit={onLogout}>
            <button className="soft-button">退出登录</button>
          </Form>
        )}
        <button className="primary" onClick={onClose}>
          完成
        </button>
      </div>
    </Modal>
  );
}
