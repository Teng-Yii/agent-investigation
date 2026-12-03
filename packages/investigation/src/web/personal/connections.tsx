import { useState } from "react";
import type { ConnectionInfo, SourceConfig } from "../../sources/types.js";
import { api } from "../team/client.js";
import { errorMessage, sourcePath, type SourceEntry } from "./api.js";
import {
  field,
  Form,
  FormText,
  Icon,
  Modal,
  Submit,
  useResource,
} from "./primitives.js";

const sourceLabel = {
  repository: "代码仓库",
  web: "平台网页 / 只读 API",
  "ssh-logs": "服务器日志（SSH）",
  mcp: "MCP",
  "ssh-postgres": "SSH PostgreSQL",
} satisfies Record<SourceConfig["kind"], string>;

type EditableConfig = Exclude<SourceConfig, { kind: "ssh-postgres" }>;
type EditableKind = EditableConfig["kind"];
const targetKinds = [
  "repository",
  "web",
  "ssh-logs",
  "mcp",
] satisfies EditableKind[];
const csv = (text: string) =>
  text
    .split(/[,，\n]/)
    .map((value) => value.trim())
    .filter(Boolean);

function targetConfig(kind: EditableKind, data: FormData): EditableConfig {
  const location = field(data, "location");
  const ref = field(data, "ref");
  const url = field(data, "url");
  const binding = field(data, "binding");
  const configFile = field(data, "configFile");
  switch (kind) {
    case "repository":
      return {
        kind,
        location,
        ...(ref ? { ref } : {}),
        ...(binding ? { authorizationBinding: binding } : {}),
      };
    case "web":
      return { kind, url, ...(binding ? { bearerBinding: binding } : {}) };
    case "mcp":
      return {
        kind,
        url,
        allowedTools: csv(field(data, "tools")),
        ...(binding ? { bearerBinding: binding } : {}),
      };
    case "ssh-logs":
      return {
        kind,
        ssh: {
          alias: field(data, "alias"),
          ...(configFile ? { configFile } : {}),
        },
        currentPath: field(data, "path"),
        archivePatterns: csv(field(data, "archives")),
        timezone: field(data, "timezone"),
      };
  }
}

function targetHostname(location: string) {
  try {
    return new URL(location).hostname;
  } catch {
    return "";
  }
}

function inferredName(config: EditableConfig) {
  switch (config.kind) {
    case "repository": {
      const name = config.location.startsWith("/")
        ? config.location.split("/").filter(Boolean).at(-1)
        : targetHostname(config.location);
      return (name || sourceLabel.repository).slice(0, 120);
    }
    case "web":
    case "mcp":
      return (targetHostname(config.url) || sourceLabel[config.kind]).slice(
        0,
        120,
      );
    case "ssh-logs":
      return config.ssh.alias;
  }
}

function ConnectionForm({
  initial,
  environment,
  onSave,
  onBack,
}: {
  initial?: SourceEntry;
  environment: string;
  onSave: (
    name: string,
    enabled: boolean,
    config: SourceConfig,
  ) => Promise<void>;
  onBack: () => void;
}) {
  const current = initial?.config;
  const [kind, setKind] = useState<EditableKind>(
    current && current.kind !== "ssh-postgres" ? current.kind : "repository",
  );
  const repository = current?.kind === "repository" ? current : undefined;
  const web = current?.kind === "web" ? current : undefined;
  const mcp = current?.kind === "mcp" ? current : undefined;
  const logs = current?.kind === "ssh-logs" ? current : undefined;
  const binding =
    repository?.authorizationBinding ??
    web?.bearerBinding ??
    mcp?.bearerBinding;
  return (
    <Form
      onSubmit={async (data) => {
        const config = targetConfig(kind, data);
        const name = field(data, "name") || inferredName(config);
        await onSave(name, data.get("enabled") === "on", config);
      }}
    >
      <label className="field">
        对象类型
        <select
          value={kind}
          disabled={Boolean(initial)}
          onChange={(event) => setKind(event.target.value as EditableKind)}
        >
          {targetKinds.map((kind) => (
            <option key={kind} value={kind}>
              {sourceLabel[kind]}
            </option>
          ))}
        </select>
      </label>
      {kind === "repository" && (
        <>
          <FormText
            label="代码仓库位置"
            name="location"
            initial={repository?.location}
            maxLength={2048}
            placeholder="/Users/me/projects/orders"
          />
          <p className="helper">
            填写工作台所在机器的仓库根目录（绝对路径），或 HTTPS / 本机回环 HTTP
            的 Git 地址。
            本地仓库未指定版本时读取当前工作树，包括未提交且未忽略的文件。
          </p>
        </>
      )}
      {kind === "web" && (
        <>
          <FormText
            key="web-url"
            label="平台或接口地址"
            name="url"
            type="url"
            initial={web?.url}
            maxLength={2048}
            placeholder="https://status.example.com/api/status"
          />
          <p className="helper">
            仅发送静态 GET 请求，支持 HTTPS 或本机回环 HTTP。
            若平台依赖浏览器登录或脚本渲染，可接入平台提供的 MCP 只读工具。
          </p>
        </>
      )}
      {kind === "ssh-logs" && (
        <>
          <FormText
            label="服务器连接（SSH配置名称）"
            name="alias"
            initial={logs?.ssh.alias}
            maxLength={120}
            placeholder="例如 test-server"
          />
          <p className="helper">
            工作台使用所在机器的 SSH
            配置名称连接远程主机。下面填写该服务器上的绝对路径。
          </p>
          <FormText
            label="远程日志路径"
            name="path"
            initial={logs?.currentPath}
            maxLength={1024}
            placeholder="/srv/app/logs/app.log"
          />
          <FormText
            label="远程归档路径（选填，逗号分隔）"
            name="archives"
            initial={logs?.archivePatterns.join(", ")}
            required={false}
            placeholder="/srv/app/logs/archive/*.log.gz"
          />
          <FormText
            label="日志时区"
            name="timezone"
            initial={
              logs?.timezone ??
              Intl.DateTimeFormat().resolvedOptions().timeZone ??
              "UTC"
            }
            maxLength={100}
            placeholder="Asia/Shanghai"
          />
        </>
      )}
      {kind === "mcp" && (
        <>
          <FormText
            key="mcp-url"
            label="MCP 服务地址"
            name="url"
            type="url"
            initial={mcp?.url}
            maxLength={2048}
            placeholder="http://127.0.0.1:4341/mcp"
          />
          <FormText
            label="允许的只读工具（逗号分隔）"
            name="tools"
            initial={mcp?.allowedTools.join(", ")}
            maxLength={2500}
            placeholder="例如 read_events, health"
          />
          <p className="helper">Agent 仅能调用这里列出的只读工具。</p>
        </>
      )}
      <FormText
        label="对象名称（选填）"
        name="name"
        initial={initial?.name}
        maxLength={120}
        required={false}
        placeholder="留空时根据地址或 SSH 配置名称命名"
      />
      <details className="target-options" key={kind}>
        <summary>高级选项</summary>
        {kind === "repository" && (
          <>
            <FormText
              label="分支、标签或提交（选填）"
              name="ref"
              initial={repository?.ref}
              maxLength={200}
              required={false}
              placeholder="例如 main 或 v1.2.0"
            />
            <p className="helper">
              远程仓库按解析出的 Git 提交读取，留空时使用远程默认版本。
            </p>
          </>
        )}
        {kind === "ssh-logs" ? (
          <FormText
            label="SSH 配置文件路径（选填）"
            name="configFile"
            initial={logs?.ssh.configFile}
            maxLength={1024}
            required={false}
            placeholder="工作台所在机器上的绝对路径"
          />
        ) : (
          <>
            <FormText
              label={
                kind === "repository"
                  ? "认证绑定名称（可选）"
                  : "Bearer 凭据绑定名称（选填）"
              }
              name="binding"
              initial={binding}
              maxLength={108}
              required={false}
              placeholder="INVESTIGATION_SOURCE_SECRET_EXAMPLE"
            />
            <p className="helper">
              {kind === "repository"
                ? "私有 HTTPS 仓库可使用工作台配置的专用认证绑定。请填写绑定名称，密钥保留在工作台配置中。"
                : "填写工作台已配置的绑定名称，密钥保留在工作台配置中。"}
            </p>
          </>
        )}
        <label className="opt-in">
          <input
            type="checkbox"
            name="enabled"
            defaultChecked={initial?.enabled ?? true}
          />
          启用此对象
        </label>
      </details>
      <p className="helper">
        所属环境 {environment}。环境仅用于划分调查范围，实际位置由对象配置决定。
      </p>
      <div className="modal-actions">
        <button className="soft-button" type="button" onClick={onBack}>
          返回
        </button>
        <Submit>保存对象</Submit>
      </div>
    </Form>
  );
}

export function ConnectionsDialog({
  project,
  environment,
  canWrite,
  canManage,
  simulated,
  selected,
  onSelection,
  onClose,
}: {
  project: string;
  environment: string;
  canWrite: boolean;
  canManage: boolean;
  simulated: boolean;
  selected: SourceEntry[];
  onSelection?: (sources: SourceEntry[]) => void;
  onClose: () => void;
}) {
  const [revision, setRevision] = useState(0);
  const [editing, setEditing] = useState<"new" | SourceEntry>();
  const [checking, setChecking] = useState<string>();
  const [toggling, setToggling] = useState<string>();
  const [checks, setChecks] = useState<Record<string, ConnectionInfo>>({});
  const [error, setError] = useState("");
  const savePath = sourcePath(project);
  const sources = useResource<SourceEntry[]>(
    sourcePath(project, environment),
    revision,
  );
  const empty = sources?.value?.length === 0;
  const save = async (
    name: string,
    enabled: boolean,
    config: SourceConfig,
    source?: SourceEntry,
  ) => {
    await api(savePath, {
      id: source?.id,
      revision: source?.revision,
      name,
      environment,
      enabled,
      config,
    });
    if (source) onSelection?.(selected.filter(({ id }) => id !== source.id));
    setRevision((value) => value + 1);
  };
  const check = async (source: SourceEntry) => {
    setChecking(source.id);
    setError("");
    try {
      const info = await api<ConnectionInfo>(`${savePath}/${source.id}/check`, {
        requestKey: crypto.randomUUID(),
      });
      setChecks((values) => ({
        ...values,
        [source.id + ":" + source.revision]: info,
      }));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setChecking(undefined);
    }
  };
  return (
    <Modal
      title={
        editing
          ? editing === "new"
            ? "新增调查对象"
            : "编辑调查对象"
          : "调查对象"
      }
      onClose={onClose}
    >
      {!editing && (
        <div className="modal-intro">
          <p>
            调查环境 {environment}。
            {onSelection
              ? "最多勾选 3 个本次允许读取的仓库、平台或服务器对象。开始后，Agent 可以在所选对象的只读范围内收集证据。"
              : "这里管理此项目的仓库、平台和服务器入口，以及各对象的只读访问范围。"}
            {canManage && " 保存后可以单独检查连接。"}
          </p>
          {simulated && onSelection && (
            <p className="target-demo-note">
              模拟模式会按预设步骤实际读取最多一个已选仓库和一个已选平台地址。分析由脚本生成，服务器日志和
              MCP 可单独检查连接。
            </p>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {editing ? (
        <ConnectionForm
          initial={editing === "new" ? undefined : editing}
          environment={environment}
          onBack={() => setEditing(undefined)}
          onSave={async (name, enabled, config) => {
            await save(
              name,
              enabled,
              config,
              editing === "new" ? undefined : editing,
            );
            setEditing(undefined);
          }}
        />
      ) : (
        <>
          {sources?.error && (
            <p role="alert" className="form-error">
              {sources.error}
            </p>
          )}
          {!sources && (
            <p className="helper" role="status">
              正在读取调查对象…
            </p>
          )}
          {empty && (
            <p className="helper">
              本环境暂无调查对象。
              {canManage
                ? "添加一个入口后，就可以选择让 Agent 从该对象取证。"
                : "可联系项目管理员添加入口。"}
            </p>
          )}
          {sources?.value?.map((source) => {
            const info = checks[source.id + ":" + source.revision];
            const selection = selected.some(
              (entry) =>
                entry.id === source.id && entry.revision === source.revision,
            );
            return (
              <section className="connection" key={source.id}>
                <div className="connection-title">
                  <Icon name="link" />
                  <strong>{source.name}</strong>
                  <span className="small-tag">
                    {source.enabled ? "已启用" : "已停用"}
                  </span>
                </div>
                <p>
                  {sourceLabel[source.kind]} · 修订 {source.revision}
                  {source.capabilities.tools?.length
                    ? ` · ${source.capabilities.tools.join("、")}`
                    : source.capabilities.tables?.length
                      ? ` · ${source.capabilities.tables.map((t) => t.id).join("、")}`
                      : ""}
                </p>
                {onSelection && source.enabled && (
                  <label>
                    <input
                      type="checkbox"
                      checked={selection}
                      disabled={!selection && selected.length >= 3}
                      onChange={(event) => {
                        const others = selected.filter(
                          (entry) => entry.id !== source.id,
                        );
                        onSelection(
                          event.target.checked ? [...others, source] : others,
                        );
                      }}
                    />
                    允许本次调查读取：{source.name}
                  </label>
                )}
                {canWrite && source.enabled && (
                  <button
                    className="text-button"
                    disabled={Boolean(checking)}
                    onClick={() => void check(source)}
                  >
                    {checking === source.id
                      ? "检查中…"
                      : `检查连接：${source.name}`}
                  </button>
                )}
                {canManage &&
                  source.config &&
                  source.kind !== "ssh-postgres" && (
                    <button
                      className="text-button"
                      onClick={() => setEditing(source)}
                    >
                      编辑：{source.name}
                    </button>
                  )}
                {canManage && source.config && (
                  <button
                    className="text-button"
                    disabled={Boolean(toggling)}
                    onClick={async () => {
                      if (!source.config) return;
                      setToggling(source.id);
                      setError("");
                      try {
                        await save(
                          source.name,
                          !source.enabled,
                          source.config,
                          source,
                        );
                      } catch (e) {
                        setError(errorMessage(e));
                      } finally {
                        setToggling(undefined);
                      }
                    }}
                  >
                    {source.enabled ? "停用" : "启用"}：{source.name}
                  </button>
                )}
                {info && (
                  <p role="status">
                    {info.ready ? "连接检查通过" : "连接未就绪"}
                    {info.capabilities.length
                      ? ` · ${info.capabilities.join("、")}`
                      : ""}
                  </p>
                )}
              </section>
            );
          })}
          <div className="modal-actions">
            {canManage && (
              <button
                className={empty ? "primary" : "soft-button"}
                onClick={() => setEditing("new")}
              >
                <Icon name="plus" />
                新增对象
              </button>
            )}
            <button
              className={empty && canManage ? "soft-button" : "primary"}
              onClick={onClose}
            >
              完成
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
