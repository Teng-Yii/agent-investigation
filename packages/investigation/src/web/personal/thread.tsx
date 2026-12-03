import { useEffect, useState } from "react";
import type { TaskRow } from "../../tasks/types.js";
import { api, labels, type Incident } from "../team/client.js";
import { withInvestigationKey } from "../team/idempotency.js";
import { activityDetail, activityLabels } from "../team/presentation.js";
import {
  canResume,
  continuationBlock,
  type ModelCatalog,
  errorMessage,
  isRunning,
  runPath,
  statusLabel,
  type Identity,
  type RunDetail,
} from "./api.js";
import { Composer } from "./composer.js";
import { saveMaterials, type EvidenceOpen } from "./evidence.js";
import { Icon } from "./primitives.js";
import { Activity, RunResult } from "./report.js";
import { ConfirmMemoryDialog } from "./resources.js";
import {
  resolveFactCitation,
  type FactCitationPosition,
} from "./report-link.js";

type LinkedEvidenceProps = {
  citationPosition?: FactCitationPosition;
  onLinkedEvidence: (target: EvidenceOpen | undefined) => void;
};

function useRun(
  incidentId: string,
  runId: string,
  reload: string,
  onRefreshed: () => void,
) {
  const [current, setCurrent] = useState<{
    reload: string;
    run?: RunDetail;
    tasks: TaskRow[];
    taskError?: string;
    error?: string;
  }>();
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const query = new URLSearchParams({ incidentId, investigationId: runId });
    const read = async () => {
      const [run, tasks] = await Promise.allSettled([
        api<RunDetail>(runPath(incidentId, runId)),
        api<TaskRow[]>(`personal/tasks?${query}`),
      ]);
      if (!active) return;
      if (run.status === "rejected") {
        setCurrent({ reload, error: errorMessage(run.reason), tasks: [] });
        return;
      }
      setCurrent({
        reload,
        run: run.value,
        tasks: tasks.status === "fulfilled" ? tasks.value : [],
        taskError:
          tasks.status === "rejected" ? errorMessage(tasks.reason) : undefined,
      });
      if (isRunning(run.value.status))
        timer = setTimeout(() => void read(), 1100);
      else onRefreshed();
    };
    void read();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [incidentId, runId, reload, onRefreshed]);
  return current?.reload === reload ? current : undefined;
}

function MaterialTags({
  item,
  materials,
  onEvidence,
}: {
  item: Incident;
  materials: Incident["materials"];
  onEvidence: (target: EvidenceOpen) => void;
}) {
  if (!materials.length) return null;
  return (
    <div className="turn-files">
      {materials.map(({ id, name }) => (
        <button
          key={id}
          type="button"
          className="file-tag"
          onClick={() => onEvidence({ incidentId: item.id, materialId: id })}
        >
          <Icon name="file" />
          {name}
        </button>
      ))}
    </div>
  );
}

function ExistingRecord({
  item,
  onEvidence,
}: {
  item: Incident;
  onEvidence: (target: EvidenceOpen) => void;
}) {
  return (
    <div className="thread">
      <article className="user-turn">
        <div className="turn-label">
          历史记录 · {labels[item.status] ?? item.status}
        </div>
        <h1 className="user-question">{item.title}</h1>
        <p className="record-scope muted">
          {item.environment} · {item.version} ·{" "}
          {new Date(item.occurred_at).toLocaleString()}
        </p>
        {!!item.impact && (
          <p className="result-copy preserve-text">{item.impact}</p>
        )}
        <MaterialTags
          item={item}
          materials={item.materials}
          onEvidence={onEvidence}
        />
      </article>
      <p className="helper">这条记录没有已保存的 Agent 调查。</p>
      {item.actions.length > 0 && (
        <details className="subtle-section">
          <summary>处理行动（{item.actions.length}）</summary>
          <ul>
            {item.actions.map((action) => (
              <li key={action.id}>
                <strong>{action.title}</strong> · {action.owner_name}
                <p>
                  {action.result} {action.evidence}
                </p>
              </li>
            ))}
          </ul>
        </details>
      )}
      {item.retrospectives.length > 0 && (
        <details className="subtle-section">
          <summary>复盘（{item.retrospectives.length}）</summary>
          <ul>
            {item.retrospectives.map((entry) => (
              <li key={entry.id}>
                <p>{entry.summary}</p>
                <p>
                  {entry.cause} {entry.lessons}
                </p>
              </li>
            ))}
          </ul>
        </details>
      )}
      {item.activities.length > 0 && (
        <details className="subtle-section">
          <summary>活动记录（{item.activities.length}）</summary>
          <ul>
            {item.activities.map((entry) => (
              <li key={entry.seq}>
                {activityLabels[entry.kind] ?? entry.kind} · {entry.actor_name}{" "}
                {activityDetail(entry.detail)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

export function Thread({
  item,
  runId,
  identity,
  modelCatalog,
  canWrite,
  onRunSelect,
  onEvidence,
  onRefreshed,
  memoryReload,
  citationPosition,
  onLinkedEvidence,
}: {
  item: Incident;
  runId?: string;
  identity: Identity;
  modelCatalog?: ModelCatalog;
  canWrite: boolean;
  onRunSelect: (runId: string) => void;
  onEvidence: (target: EvidenceOpen) => void;
  onRefreshed: () => void;
  memoryReload: number;
} & LinkedEvidenceProps) {
  const selected =
    item.investigations.find((run) => run.id === runId) ??
    item.investigations[0];
  if (!selected) return <ExistingRecord item={item} onEvidence={onEvidence} />;
  return (
    <InvestigationThread
      key={selected.id}
      item={item}
      activeRun={selected}
      identity={identity}
      modelCatalog={modelCatalog}
      canWrite={canWrite}
      onRunSelect={onRunSelect}
      onEvidence={onEvidence}
      onRefreshed={onRefreshed}
      memoryReload={memoryReload}
      citationPosition={citationPosition}
      onLinkedEvidence={onLinkedEvidence}
    />
  );
}

function InvestigationThread({
  item,
  activeRun,
  identity,
  modelCatalog,
  canWrite,
  onRunSelect,
  onEvidence,
  onRefreshed,
  memoryReload,
  citationPosition,
  onLinkedEvidence,
}: {
  item: Incident;
  activeRun: Incident["investigations"][number];
  identity: Identity;
  modelCatalog?: ModelCatalog;
  canWrite: boolean;
  onRunSelect: (runId: string) => void;
  onEvidence: (target: EvidenceOpen) => void;
  onRefreshed: () => void;
  memoryReload: number;
} & LinkedEvidenceProps) {
  const [reload, setReload] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [remembered, setRemembered] = useState<number>();
  const { id: runId, question } = activeRun;
  const refresh = () => setReload((count) => count + 1);
  const response = useRun(
    item.id,
    runId,
    `${reload}:${memoryReload}`,
    onRefreshed,
  );
  const run = response?.run;
  const linkedCitation =
    citationPosition && run
      ? resolveFactCitation(run, runId, citationPosition)
      : undefined;
  useEffect(() => {
    if (citationPosition)
      onLinkedEvidence(
        linkedCitation
          ? {
              incidentId: item.id,
              materialId: linkedCitation.materialId,
              citation: linkedCitation,
            }
          : undefined,
      );
  }, [citationPosition, linkedCitation, item.id, onLinkedEvidence]);
  const materials = item.materials;
  const selectedMaterials = run?.selectedMaterialIds
    ? materials.filter(({ id }) => run.selectedMaterialIds?.includes(id))
    : materials;
  const running = isRunning(run?.status);
  const writable = canWrite && item.status !== "closed";
  const canRemember =
    writable &&
    run &&
    ["partial", "completed"].includes(run.status) &&
    [...run.report.facts, ...run.report.hypotheses].some(
      (c) => c.evidence.length > 0,
    ) &&
    run.scope?.revision !== remembered;
  const blockReason = run && continuationBlock(modelCatalog, run);
  const canKeepGoing =
    writable &&
    run &&
    (running ||
      (identity.modelEnabled && !blockReason && canResume(run.status)));
  const cancel = async () => {
    await api(`${runPath(item.id, runId)}/cancel`, {});
    refresh();
  };
  return (
    <>
      <div className="thread">
        {item.investigations.length > 1 && (
          <label className="field run-choice">
            查看这条记录的其他调查
            <select value={runId} onChange={(e) => onRunSelect(e.target.value)}>
              {item.investigations.map((choice) => (
                <option key={choice.id} value={choice.id}>
                  {choice.question} · {statusLabel(choice.status)}
                </option>
              ))}
            </select>
          </label>
        )}
        <article className="user-turn">
          <div className="turn-label">你</div>
          <h1 className="user-question preserve-text">
            {run?.question ?? question}
          </h1>
          <p className="record-scope muted">
            {(run?.routeLabel || run?.routeId) && (
              <>调查模型 {run.routeLabel || run.routeId} · </>
            )}
            环境 {run?.scope?.environment ?? item.environment} · 版本{" "}
            {run?.scope?.version ?? item.version} · 始于{" "}
            {new Date(
              run?.scope?.timeStart ?? item.occurred_at,
            ).toLocaleString()}
            {run?.scope && ` · 范围 r${run.scope.revision}`}
          </p>
          <MaterialTags
            item={item}
            materials={selectedMaterials}
            onEvidence={onEvidence}
          />
          {run?.selectedMaterialIds &&
            materials.some((m) => !run.selectedMaterialIds?.includes(m.id)) && (
              <details className="subtle-section">
                <summary>其他已保存材料</summary>
                <MaterialTags
                  item={item}
                  materials={materials.filter(
                    (m) => !run.selectedMaterialIds?.includes(m.id),
                  )}
                  onEvidence={onEvidence}
                />
              </details>
            )}
        </article>
        <article className="agent-turn">
          <div className="turn-label agent-label">
            <span className="mini-mark">
              <Icon name="search" />
            </span>
            调查 Agent
          </div>
          {response?.error && (
            <p role="alert" className="form-error">
              {response.error}{" "}
              <button className="text-button" onClick={refresh}>
                重试读取
              </button>
            </p>
          )}
          {!response && (
            <p className="helper" role="status">
              正在读取调查记录…
            </p>
          )}
          {run && (
            <>
              {citationPosition && !linkedCitation && (
                <p role="alert" className="form-error">
                  这条引用的范围修订已变化，或事实引用已不可用。请在当前报告中重新选择证据。
                </p>
              )}
              <Activity
                run={run}
                tasks={response.tasks}
                taskError={response.taskError}
                onReload={refresh}
              />
              <RunResult
                run={run}
                materials={materials}
                onEvidence={(citation) =>
                  onEvidence({
                    incidentId: item.id,
                    materialId: citation.materialId,
                    citation,
                  })
                }
                onRemember={canRemember ? () => setConfirming(true) : undefined}
              />
              {remembered !== undefined &&
                remembered === run.scope?.revision && (
                  <p role="status" className="helper">
                    已保存人工核实结果，可在调查记忆中查看。
                  </p>
                )}
            </>
          )}
        </article>
      </div>
      {writable && run && canResume(run.status) && blockReason && (
        <p className="bottom-note">{blockReason}</p>
      )}
      {canKeepGoing && (
        <div className="followup">
          <Composer
            followup
            running={running}
            onCancel={cancel}
            onEvidence={onEvidence}
            onSubmit={async (text, pending, saved) => {
              if (!run.scope) throw Error("缺少调查范围，无法继续调查。");
              if ((run.selectedMaterialIds?.length ?? 0) + pending.length > 20)
                throw Error("已选和新增的材料不能超过 20 份。");
              const materialIds = await saveMaterials(
                item.id,
                pending,
                saved,
                run.scope.timeStart,
              );
              const request = {
                text,
                materialIds,
                revision: run.scope.revision,
                timeBudgetMs: 300000,
              };
              await withInvestigationKey(
                identity.user.id,
                `${item.id}:${runId}:continue`,
                request,
                (requestKey) =>
                  api(`${runPath(item.id, runId)}/continue`, {
                    ...request,
                    requestKey,
                  }),
              );
              refresh();
            }}
          />
          <p className="bottom-note">
            续查保留原调查和累计费用。本轮最多执行 5 分钟。
          </p>
        </div>
      )}
      {confirming && (
        <ConfirmMemoryDialog
          investigationId={runId}
          onClose={() => setConfirming(false)}
          onSaved={() => setRemembered(run?.scope?.revision)}
        />
      )}
    </>
  );
}
