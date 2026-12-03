import { useState } from "react";
import type { Incident, Project } from "../team/client.js";
import { Composer, ScopeEditor, type ScopeDraft } from "./composer.js";
import { RoutePicker } from "./model-selection.js";
import type { ModelCatalog, BasisRecord, SourceEntry } from "./api.js";
import type { EvidenceOpen, PendingMaterial } from "./evidence.js";
import { Icon } from "./primitives.js";

type Submission = (
  question: string,
  pending: PendingMaterial[],
  saved: Map<string, string>,
  existing?: { incidentId: string; materialIds: string[] },
) => Promise<void>;
type DraftActions = {
  canWrite: boolean;
  canStart: boolean;
  inputsReady?: boolean;
  modelEnabled: boolean;
  catalog?: ModelCatalog;
  routeId: string;
  onRoute: (id: string) => void;
  onSetup?: () => void;
  installer?: boolean;
  sources: SourceEntry[];
  basis: BasisRecord[];
  onConnections?: () => void;
  onBasis?: () => void;
  availableRules?: number;
  resourceStatus?: string;
  onRetryInputs?: () => void;
  onMaterialCount?: (count: number) => void;
  onEdited?: () => void;
  onRemoveSource: (id: string) => void;
  onRemoveBasis: (id: string) => void;
  onEvidence: (target: EvidenceOpen) => void;
  onSubmit: Submission;
};

export function DraftEditor({
  project,
  scope,
  starting,
  draftCounter,
  changeScope,
  ...actions
}: DraftActions & {
  project?: Project;
  scope: ScopeDraft;
  starting: boolean;
  draftCounter: number;
  changeScope: (scope: ScopeDraft) => void;
}) {
  return (
    <div className="landing">
      <div className="hero-symbol">
        <Icon name="search" />
      </div>
      <h1>你想查清什么？</h1>
      <p className="intro">
        描述问题，按需选择调查对象或补充材料。
        <br />
        Agent 会在你授权的范围内查找证据。
      </p>
      {project && (
        <ScopeEditor
          project={project}
          scope={scope}
          onChange={changeScope}
          disabled={!actions.canWrite || starting}
        />
      )}
      {project && actions.canWrite && actions.catalog && (
        <RoutePicker
          catalog={actions.catalog}
          value={actions.routeId}
          onChange={actions.onRoute}
          disabled={starting}
          onSetup={actions.onSetup}
          installer={actions.installer}
        />
      )}
      {project && !actions.canWrite && actions.onConnections && (
        <button
          type="button"
          className="text-button"
          onClick={actions.onConnections}
        >
          查看项目读取来源
        </button>
      )}
      {project && actions.canWrite && (
        <Composer
          key={draftCounter}
          submitDisabled={!actions.canStart || actions.inputsReady === false}
          onEvidence={actions.onEvidence}
          onConnections={actions.onConnections}
          onBasis={actions.onBasis}
          availableRules={actions.availableRules}
          resourceStatus={actions.resourceStatus}
          onRetryInputs={actions.onRetryInputs}
          onMaterialCount={actions.onMaterialCount}
          onRemoveSource={actions.onRemoveSource}
          onRemoveBasis={actions.onRemoveBasis}
          sources={actions.sources}
          basis={actions.basis}
          onSubmit={actions.onSubmit}
        />
      )}
      <DraftLimitations
        project={project}
        canWrite={actions.canWrite}
        canStart={actions.canStart}
        modelEnabled={actions.modelEnabled}
        catalog={actions.catalog}
      />
      {project && actions.canWrite && (
        <div className="below-composer">
          <span>提交后保存问题与材料，请先脱敏</span>
          {actions.canStart && (
            <span className="optional-note">⌘ / Ctrl + Enter 开始调查</span>
          )}
        </div>
      )}
    </div>
  );
}

function DraftLimitations({
  project,
  canWrite,
  canStart,
  modelEnabled,
  catalog,
}: Pick<DraftActions, "canWrite" | "canStart" | "modelEnabled" | "catalog"> & {
  project?: Project;
}) {
  if (!project)
    return (
      <p className="form-error">暂无可访问的项目，请联系管理员分配访问权限。</p>
    );
  if (!canWrite)
    return (
      <p className="form-error">
        你对此项目只有查看权限，可从历史中打开已有记录。
      </p>
    );
  if (catalog) return null;
  if (!modelEnabled)
    return <p className="form-error">当前模型未启用，可以浏览历史和证据。</p>;
  if (!canStart)
    return (
      <p className="form-error">
        当前账号没有可用的模拟预算周期，可以浏览历史和证据。
      </p>
    );
  return null;
}

export function SavedDraft({
  item,
  title,
  project,
  ...actions
}: DraftActions & { item: Incident; title: string; project?: Project }) {
  // Prior basis snapshots are retained for audit, but only explicit current
  // basis selections may be sent to a new run.
  const materials = item.materials.filter(
    (m) => !m.source.startsWith("预置依据（非运行观测）"),
  );
  const [excluded, setExcluded] = useState<string[]>([]);
  const editing = actions.canWrite && item.status !== "closed";
  return (
    <div className="thread">
      <article className="user-turn">
        <div className="turn-label">
          <span className="small-tag">草稿 · 未开始</span>
        </div>
        <h1 className="user-question preserve-text">{title}</h1>
        <p className="record-scope muted">
          环境 {item.environment} · 版本 {item.version} · 始于{" "}
          {new Date(item.occurred_at).toLocaleString()}
        </p>
        <p className="result-copy">
          问题和范围已保留。可以添加调查对象让 Agent 取证，或选用已保存的材料。
        </p>
        {materials.length > 0 && (
          <div className="saved-materials">
            <h2>已保存材料</h2>
            {materials.map((material) => (
              <div className="saved-material" key={material.id}>
                {editing && (
                  <label className="saved-material-check">
                    <input
                      type="checkbox"
                      checked={!excluded.includes(material.id)}
                      onChange={(e) => {
                        actions.onEdited?.();
                        setExcluded((list) =>
                          e.target.checked
                            ? list.filter((id) => id !== material.id)
                            : [...list, material.id],
                        );
                      }}
                    />
                    <span className="sr-only">本次使用：{material.name}</span>
                  </label>
                )}
                <button
                  className="file-tag"
                  type="button"
                  onClick={() =>
                    actions.onEvidence({
                      incidentId: item.id,
                      materialId: material.id,
                    })
                  }
                >
                  <Icon name="file" />
                  {material.name}
                </button>
              </div>
            ))}
          </div>
        )}
      </article>
      {editing && actions.catalog && (
        <RoutePicker
          catalog={actions.catalog}
          value={actions.routeId}
          onChange={actions.onRoute}
          onSetup={actions.onSetup}
          installer={actions.installer}
        />
      )}
      {editing && (
        <Composer
          initialQuestion={title}
          savedMaterialCount={
            materials.filter(({ id }) => !excluded.includes(id)).length
          }
          fixedQuestion
          submitDisabled={!actions.canStart || actions.inputsReady === false}
          onEvidence={actions.onEvidence}
          onBasis={actions.onBasis}
          availableRules={actions.availableRules}
          resourceStatus={actions.resourceStatus}
          onRetryInputs={actions.onRetryInputs}
          onMaterialCount={actions.onMaterialCount}
          onRemoveSource={actions.onRemoveSource}
          onRemoveBasis={actions.onRemoveBasis}
          onConnections={actions.onConnections}
          sources={actions.sources}
          basis={actions.basis}
          onSubmit={(question, pending, saved) =>
            actions.onSubmit(question, pending, saved, {
              incidentId: item.id,
              materialIds: materials
                .filter(({ id }) => !excluded.includes(id))
                .map(({ id }) => id),
            })
          }
        />
      )}
      <DraftLimitations
        project={project}
        canWrite={actions.canWrite}
        canStart={actions.canStart}
        modelEnabled={actions.modelEnabled}
        catalog={actions.catalog}
      />
    </div>
  );
}
