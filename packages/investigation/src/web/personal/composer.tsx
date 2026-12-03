import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { KeyboardEvent, FormEvent } from "react";
import { api, type Project } from "../team/client.js";
import { withInvestigationKey } from "../team/idempotency.js";
import { startPolicy } from "./model-selection.js";
import {
  errorMessage,
  localDateTime,
  type BasisRecord,
  type Identity,
  type SourceEntry,
  type WorkspaceData,
} from "./api.js";
import {
  EvidenceDialog,
  saveMaterials,
  type EvidenceOpen,
  type PendingMaterial,
} from "./evidence.js";
import { Icon } from "./primitives.js";

export type ScopeDraft = {
  environment: string;
  version: string;
  timeStart: string;
};
export const defaultScope = (): ScopeDraft => ({
  environment: "local",
  version: "unspecified",
  timeStart: localDateTime(),
});

export interface Preferences {
  routeId?: string;
  memoryEnabled: boolean;
  cooperationEnabled: boolean;
  period: string;
  budgetYuan: string;
}

export const DraftEditContext = createContext<(dirty: boolean) => void>(
  () => {},
);

type ComposerProps = {
  availableRules?: number;
  resourceStatus?: string;
  onRetryInputs?: () => void;
  savedMaterialCount?: number;
  onMaterialCount?: (count: number) => void;
  followup?: boolean;
  initialQuestion?: string;
  fixedQuestion?: boolean;
  running?: boolean;
  submitDisabled?: boolean;
  onSubmit: (
    question: string,
    pending: PendingMaterial[],
    saved: Map<string, string>,
  ) => Promise<void>;
  onCancel?: () => Promise<void>;
  onEvidence: (evidence: EvidenceOpen) => void;
  onConnections?: () => void;
  onBasis?: () => void;
  onRemoveSource?: (id: string) => void;
  onRemoveBasis?: (id: string) => void;
  sources?: SourceEntry[];
  basis?: BasisRecord[];
};

export function Composer({
  availableRules,
  resourceStatus,
  onRetryInputs,
  savedMaterialCount = 0,
  onMaterialCount,
  followup = false,
  initialQuestion = "",
  fixedQuestion = false,
  running = false,
  submitDisabled = false,
  onCancel,
  onEvidence,
  onSubmit,
  onConnections,
  onBasis,
  onRemoveSource,
  onRemoveBasis,
  sources = [],
  basis = [],
}: ComposerProps) {
  const [question, setQuestion] = useState(initialQuestion);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingMaterial[]>([]);
  const [adding, setAdding] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const saved = useRef(new Map<string, string>());
  const textarea = useRef<HTMLTextAreaElement>(null);
  const sending = useRef(false);

  const setDirty = useContext(DraftEditContext);
  const materialCount = pending.length + savedMaterialCount;
  useEffect(() => {
    setDirty(question !== initialQuestion || pending.length > 0);
    return () => setDirty(false);
  }, [question, initialQuestion, pending.length, setDirty]);
  useEffect(() => {
    onMaterialCount?.(materialCount);
  }, [materialCount, onMaterialCount]);

  const overMaterialLimit = materialCount + basis.length > 20;
  const begin = async () => {
    if (sending.current || running || submitDisabled || overMaterialLimit)
      return;
    const text = question.trim();
    if (!text && (!followup || !pending.length)) {
      setError(followup ? "请继续追问或补充资料。" : "先描述你想查清的问题。");
      textarea.current?.focus();
      return;
    }
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      await onSubmit(text, pending, saved.current);
      setQuestion("");
      setPending([]);
      saved.current.clear();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  const cancel = async () => {
    if (!onCancel || cancelling) return;
    setCancelling(true);
    setError("");
    try {
      await onCancel();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setCancelling(false);
    }
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void begin();
  };
  const onShortcut = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.key === "Enter" &&
      (event.metaKey || event.ctrlKey) &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      void begin();
    }
  };
  const locked = running || busy;
  return (
    <>
      <form
        onSubmit={submit}
        className="question-box"
        aria-busy={busy || running}
      >
        <label className="sr-only" htmlFor="question">
          {followup ? "继续追问" : "描述问题"}
        </label>
        <textarea
          id="question"
          ref={textarea}
          value={question}
          placeholder={
            followup
              ? "继续追问，或补充新的线索…"
              : "例如：订单接口上线后偶发超时。请查看仓库和平台状态，帮我定位原因。"
          }
          maxLength={4000}
          disabled={locked}
          readOnly={fixedQuestion}
          onChange={(event) => {
            setQuestion(event.target.value);
            if (error) setError("");
          }}
          onKeyDown={onShortcut}
        />
        {pending.length > 0 && (
          <div className="chips">
            {pending.map((material) => (
              <div className="chip" key={material.key}>
                <button
                  className="chip-name"
                  type="button"
                  onClick={() => onEvidence({ local: material })}
                >
                  <Icon name={material.kind === "code" ? "code" : "file"} />
                  <span>{material.name}</span>
                </button>
                <button
                  className="chip-remove"
                  type="button"
                  disabled={locked}
                  aria-label={`移除 ${material.name}`}
                  onClick={() =>
                    setPending((list) =>
                      list.filter((entry) => entry.key !== material.key),
                    )
                  }
                >
                  <Icon name="close" />
                </button>
              </div>
            ))}
          </div>
        )}
        {!followup && (
          <div className="draft-inputs">
            <div className="input-summary">
              <div className="input-summary-head">
                <strong>本次读取</strong>
                <button
                  className="text-button"
                  type="button"
                  disabled={locked || !onConnections}
                  onClick={onConnections}
                >
                  选择调查对象
                </button>
              </div>
              {sources.length === 0 && (
                <p className="helper">尚未选择调查对象</p>
              )}
              {sources.length > 0 && (
                <div className="input-chips">
                  {sources.map((source) => (
                    <div className="chip" key={source.id}>
                      <button
                        className="chip-name"
                        type="button"
                        disabled={locked || !onConnections}
                        onClick={onConnections}
                      >
                        <Icon name="link" />
                        <span>
                          {source.name} · r{source.revision}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="chip-remove"
                        disabled={locked || !onConnections}
                        aria-label={`移除调查对象 ${source.name}`}
                        onClick={() => onRemoveSource?.(source.id)}
                      >
                        <Icon name="close" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="input-summary">
              <div className="input-summary-head">
                <strong>
                  已应用{" "}
                  {basis.filter((record) => record.kind === "procedure").length}{" "}
                  条项目规则
                </strong>
                <button
                  className="text-button"
                  type="button"
                  disabled={locked || !onBasis}
                  onClick={onBasis}
                >
                  查看与选择
                </button>
              </div>
              <p className="helper">
                {availableRules === undefined
                  ? "核对当前环境的可用规则后，将显示数量。"
                  : availableRules > 20
                    ? `当前环境有 ${availableRules} 条可用规则，材料与规则合计最多 20 份，请选择本次需要的条目。`
                    : `当前环境有 ${availableRules} 条可用规则`}
              </p>
              {basis.length > 0 && (
                <div className="input-chips">
                  {basis.map((record) => (
                    <div className="chip" key={record.id}>
                      <button
                        className="chip-name"
                        type="button"
                        disabled={locked || !onBasis}
                        onClick={onBasis}
                      >
                        <Icon name="file" />
                        <span>
                          {record.name} · r{record.revision}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="chip-remove"
                        disabled={locked || !onBasis}
                        aria-label={`移除背景或规则 ${record.name}`}
                        onClick={() => onRemoveBasis?.(record.id)}
                      >
                        <Icon name="close" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
            {overMaterialLimit && (
              <p className="form-error" role="alert">
                材料与背景、规则合计 {materialCount + basis.length}{" "}
                份，请移除多出的条目后开始调查（最多 20 份）。
              </p>
            )}
            {resourceStatus && (
              <p className="helper" role="status">
                {resourceStatus}{" "}
                {onRetryInputs && (
                  <button
                    className="text-button"
                    type="button"
                    onClick={onRetryInputs}
                  >
                    重新读取
                  </button>
                )}
              </p>
            )}
          </div>
        )}
        <div className="composer-actions">
          <div className="action-group">
            <button
              className="soft-button"
              type="button"
              disabled={locked || materialCount + basis.length >= 20}
              onClick={() => setAdding(true)}
            >
              <Icon name="attach" />
              补充资料
            </button>
          </div>
          {running && onCancel ? (
            <button
              className="soft-button"
              type="button"
              disabled={cancelling}
              onClick={() => void cancel()}
            >
              <Icon name="stop" />
              {cancelling ? "正在停止…" : "停止调查"}
            </button>
          ) : (
            <button
              className="primary"
              type="submit"
              disabled={locked || submitDisabled || overMaterialLimit}
            >
              {busy ? "提交中…" : followup ? "继续调查" : "开始调查"}
              <Icon name="arrow" />
            </button>
          )}
        </div>
      </form>
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {adding && (
        <EvidenceDialog
          onClose={() => setAdding(false)}
          onAdd={(material) => setPending((list) => [...list, material])}
        />
      )}
    </>
  );
}

export function ScopeEditor({
  project,
  scope,
  onChange,
  disabled,
}: {
  project: Project;
  scope: ScopeDraft;
  onChange: (scope: ScopeDraft) => void;
  disabled?: boolean;
}) {
  return (
    <details className="scope-editor">
      <summary>
        <Icon name="shield" />
        <span>调查范围</span>
        <span className="scope-values">
          {project.name} · {scope.environment || "待填写"} ·{" "}
          {scope.version || "待填写"} · {scope.timeStart.replace("T", " ")}
        </span>
      </summary>
      <div className="scope-fields">
        <label className="field">
          环境
          <input
            value={scope.environment}
            disabled={disabled}
            maxLength={120}
            onChange={(e) =>
              onChange({ ...scope, environment: e.target.value })
            }
          />
        </label>
        <label className="field">
          版本
          <input
            value={scope.version}
            disabled={disabled}
            maxLength={120}
            onChange={(e) => onChange({ ...scope, version: e.target.value })}
          />
        </label>
        <label className="field">
          起始时间
          <input
            type="datetime-local"
            disabled={disabled}
            value={scope.timeStart}
            onChange={(e) => onChange({ ...scope, timeStart: e.target.value })}
          />
        </label>
      </div>
      <p className="helper">
        按实际环境、版本和时间填写。环境标签用于分组，调查对象另行指定读取位置。
      </p>
    </details>
  );
}

export async function startNewInvestigation({
  identity,
  workspace,
  projectId,
  scope,
  question,
  pending,
  saved,
  sources,
  basis,
  preferences,
  existing,
}: {
  identity: Identity;
  workspace: WorkspaceData;
  projectId: string;
  scope: ScopeDraft;
  question: string;
  pending: PendingMaterial[];
  saved: Map<string, string>;
  sources: SourceEntry[];
  basis: BasisRecord[];
  preferences: Preferences;
  existing?: { incidentId: string; materialIds: string[] };
}) {
  const { environment, version } = scope;
  const startAt = Date.parse(scope.timeStart);
  if (!environment.trim() || !version.trim() || !Number.isFinite(startAt))
    throw Error("请在调查范围中填好环境、版本和起始时间。");
  if (startAt > Date.now()) throw Error("调查起始时间不能晚于现在。");
  if (!identity.modelEnabled || identity.modelMode === "manual")
    throw Error("当前未启用调查模型。");
  if (pending.length + basis.length + (existing?.materialIds.length ?? 0) > 20)
    throw Error("手工材料与项目背景、规则合计不能超过 20 份。");
  const policy = startPolicy(identity, workspace, preferences);
  const timeStart = new Date(startAt).toISOString();
  const draftInput = {
    projectId,
    environment: environment.trim(),
    version: version.trim(),
    timeStart,
    question,
  };
  const submit = async (incidentId: string) => {
    const uploaded = await saveMaterials(incidentId, pending, saved, timeStart);
    const sourceBindings = sources
      .map(({ id, revision }) => ({ id, revision }))
      .sort((a, b) => a.id.localeCompare(b.id));
    const input = {
      incidentId,
      question,
      materialIds: [...(existing?.materialIds ?? []), ...uploaded],
      sourceIds: sourceBindings.map(({ id }) => id),
      sourceBindings,
      basis: basis
        .map(({ id, revision }) => ({ id, revision }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      ...policy,
      memoryEnabled: preferences.memoryEnabled,
      cooperationEnabled: preferences.cooperationEnabled,
    };
    const { id: runId } = await withInvestigationKey(
      identity.user.id,
      incidentId,
      input,
      (requestKey) =>
        api<{ id: string }>("personal/investigations", {
          ...input,
          requestKey,
        }),
    );
    return { incidentId, runId };
  };
  if (existing) return submit(existing.incidentId);
  return withInvestigationKey(
    identity.user.id,
    `personal-draft:${projectId}`,
    draftInput,
    async (draftKey) => {
      const { id: incidentId } = await api<{ id: string }>("personal/drafts", {
        ...draftInput,
        requestKey: draftKey,
      });
      return submit(incidentId);
    },
  );
}
