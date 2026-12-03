import { repositoryName } from "../../sources/repository-name.js";
import { useState } from "react";
import { api, type Project } from "../team/client.js";
import { withInvestigationKey } from "../team/idempotency.js";
import {
  errorMessage,
  projectDisplayName,
  projectNotesTitle,
  statusLabel,
  type HistoryRow,
  type Identity,
} from "./api.js";
import { Form, Icon, Modal, useResource } from "./primitives.js";

export { repositoryName };

export function CreateProjectDialog({
  identity,
  onClose,
  onCreated,
  confirmLeave,
}: {
  identity: Identity;
  confirmLeave: () => boolean;
  onClose: () => void;
  onCreated: (project: Project) => void;
}) {
  const [repository, setRepository] = useState("");
  const [customName, setCustomName] = useState<string>();
  const [picking, setPicking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const name = customName ?? repositoryName(repository);
  const pick = async () => {
    setPicking(true);
    setError("");
    try {
      const { path } = await api<{ path: string | null }>(
        "personal/pick-repository-directory",
        {},
      );
      if (path) setRepository(path);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPicking(false);
    }
  };
  return (
    <Modal title="新建项目" onClose={onClose} closeDisabled={picking || saving}>
      <Form
        onSubmit={async () => {
          const data = {
            name: name.trim(),
            ...(repository.trim() ? { repository: repository.trim() } : {}),
          };
          if (!data.name) throw Error("请填写项目名称。");
          if (!confirmLeave()) return;
          setSaving(true);
          try {
            const project = await withInvestigationKey(
              identity.user.id,
              "personal-project",
              data,
              (requestKey) =>
                api<Project>("personal/projects", { ...data, requestKey }),
            );
            onCreated(project);
          } finally {
            setSaving(false);
          }
        }}
      >
        <label className="field">
          仓库目录（选填）
          <input
            name="repository"
            maxLength={2048}
            placeholder="本机绝对路径或 HTTPS Git 地址"
            value={repository}
            disabled={picking}
            onChange={(e) => setRepository(e.target.value)}
          />
        </label>
        {identity.canPickRepositoryDirectory && (
          <button
            className="soft-button"
            type="button"
            disabled={picking}
            onClick={() => void pick()}
          >
            {picking ? "正在选择文件夹…" : "选择本机文件夹"}
          </button>
        )}
        <p className="helper">
          绑定的仓库会在新调查的「本次读取」中预选。需要日志、网页等其他来源时，也可以在那里添加。
        </p>
        <label className="field">
          项目名称
          <input
            name="name"
            required
            maxLength={120}
            value={name}
            disabled={picking}
            onChange={(e) => setCustomName(e.target.value)}
          />
        </label>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button
            type="button"
            className="soft-button"
            disabled={picking}
            onClick={onClose}
          >
            取消
          </button>
          <button type="submit" className="primary" disabled={picking}>
            创建项目
          </button>
        </div>
      </Form>
    </Modal>
  );
}

export function ProjectChooser({
  projects,
  onSelect,
  onCreate,
}: {
  projects: Project[];
  onSelect: (id: string) => void;
  onCreate?: () => void;
}) {
  return (
    <div className="project-chooser">
      <h1>选择项目</h1>
      <p className="intro">
        {projects.length
          ? "打开项目，查看已有调查或开始新调查。"
          : "暂无可访问的项目。"}
      </p>
      <div className="project-list">
        {projects.map((project) => (
          <button
            className="project-choice"
            key={project.id}
            aria-label={`进入 ${projectDisplayName(project)}`}
            onClick={() => onSelect(project.id)}
          >
            <Icon name="file" />
            <span>{projectDisplayName(project)}</span>
            {project.role === "viewer" && <small>只读</small>}
            <Icon name="chevron" />
          </button>
        ))}
      </div>
      {onCreate && (
        <button className="primary" onClick={onCreate}>
          <Icon name="plus" />
          新建项目
        </button>
      )}
    </div>
  );
}

function ProjectHistory({
  projectId,
  selectedId,
  reload,
  busy,
  onSelect,
}: {
  projectId: string;
  selectedId?: string;
  reload: number;
  busy: boolean;
  onSelect: (projectId: string, row: HistoryRow) => void;
}) {
  const [retry, setRetry] = useState(0);
  const history = useResource<HistoryRow[]>(
    `personal/history?${new URLSearchParams({ projectId })}`,
    reload + retry,
  );
  return (
    <div className="project-history">
      {history?.error && (
        <p className="history-empty form-error" role="alert">
          {history.error}
          <button
            className="text-button"
            onClick={() => setRetry((n) => n + 1)}
          >
            重试
          </button>
        </p>
      )}
      {!history && (
        <p className="history-empty" role="status">
          正在读取调查历史…
        </p>
      )}
      {history?.value?.length === 0 && (
        <p className="history-empty">暂无调查记录</p>
      )}
      {history?.value?.map((row) => {
        const title = row.question ?? row.title;
        const active = selectedId === row.id;
        return (
          <button
            key={row.id}
            type="button"
            className={`history-item ${active ? "active" : ""}`}
            aria-current={active ? "page" : undefined}
            disabled={busy}
            title={
              row.investigation_status
                ? `${title} · ${statusLabel(row.investigation_status)}`
                : title
            }
            onClick={() => onSelect(projectId, row)}
          >
            <span className="history-dot" aria-hidden="true" />
            <span className="history-title">{title}</span>
            {row.is_draft && !row.investigation_id && (
              <span className="small-tag">草稿</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function ProjectNavigation({
  projects,
  projectId,
  expanded,
  selectedId,
  reload,
  busy,
  onToggle,
  onGroup,
  onNew,
  onSelect,
}: {
  projects: Project[];
  projectId: string;
  expanded: Set<string>;
  selectedId?: string;
  reload: number;
  busy: boolean;
  onToggle: (id: string) => void;
  onGroup: (id: string) => void;
  onNew: (id: string) => void;
  onSelect: (projectId: string, row: HistoryRow) => void;
}) {
  return (
    <nav className="history project-navigation" aria-label="调查历史">
      {projects.map((project) => {
        const current = project.id === projectId;
        const open = expanded.has(project.id);
        const name = projectDisplayName(project);
        return (
          <section
            key={project.id}
            aria-label={name}
            className={`project-group ${current ? "current" : ""}`}
          >
            <div className="project-group-row">
              <button
                className="project-toggle"
                aria-expanded={open}
                aria-label={`${open ? "收起" : "展开"} ${name}`}
                onClick={() => onToggle(project.id)}
              >
                <Icon name="chevron" />
              </button>
              <button
                className="project-group-title"
                disabled={busy}
                onClick={() => onGroup(project.id)}
                title={name}
              >
                <span>{name}</span>
              </button>
              {project.role !== "viewer" && (
                <button
                  className="project-new"
                  onClick={() => onNew(project.id)}
                  disabled={busy}
                  aria-label={`在 ${name} 新建调查`}
                  title="新建调查"
                >
                  <Icon name="plus" />
                </button>
              )}
            </div>
            {open && (
              <ProjectHistory
                projectId={project.id}
                selectedId={current ? selectedId : undefined}
                reload={current ? reload : 0}
                busy={busy}
                onSelect={onSelect}
              />
            )}
          </section>
        );
      })}
    </nav>
  );
}

export function ProjectResources({
  projectName,
  environment,
  onOpen,
  onClose,
}: {
  projectName: string;
  environment: string;
  onOpen: (kind: "basis" | "memory") => void;
  onClose: () => void;
}) {
  return (
    <Modal title="项目资料" onClose={onClose}>
      <p className="modal-intro">
        {projectName} · {environment}
      </p>
      <div className="project-list">
        <button className="project-choice" onClick={() => onOpen("basis")}>
          <Icon name="file" />
          <span>{projectNotesTitle}</span>
          <Icon name="chevron" />
        </button>
        <button className="project-choice" onClick={() => onOpen("memory")}>
          <Icon name="clock" />
          <span>项目记忆</span>
          <Icon name="chevron" />
        </button>
      </div>
    </Modal>
  );
}
