import React, { useCallback, useState } from "react";
import {
  localDateTime,
  projectDisplayName,
  projectNotesTitle,
  scoped,
  sourcePath,
} from "../../investigation/src/web/personal/api.ts";
import { snapshotInputs } from "../../investigation/src/web/personal/project-inputs.ts";
import { RoutePicker } from "../../investigation/src/web/personal/model-selection.tsx";
import {
  buildStart,
  initialProject,
  pendingStart,
  projectPreferenceKey,
  startInvestigation,
} from "./workbench.js";
import {
  ReadState,
  selectedQuestion,
  useAction,
  useRead,
} from "./controls.jsx";

export function Draft({
  auth,
  workspace,
  sessionId,
  storageKey,
  onStarted,
  onUncertain,
  onBack,
  onPick,
  initialSelection,
}) {
  const preferenceKey = projectPreferenceKey(
    auth.origin,
    auth.identity.user.id,
  );
  const [projectId, setProjectId] = useState(() =>
    initialProject(workspace.projects, localStorage.getItem(preferenceKey)),
  );
  const [submitting, setSubmitting] = useState(false);
  if (!workspace.projects.length) return <p>暂无可访问项目。</p>;
  return (
    <>
      <div className="iw-line">
        <strong>新建调查</strong>
        <button
          type="button"
          className="iw-link"
          disabled={submitting}
          onClick={onPick}
        >
          接续已有调查
        </button>
      </div>
      <label>
        项目
        <select
          value={projectId}
          disabled={submitting}
          onChange={(e) => {
            const chosen = e.target.value;
            localStorage.setItem(preferenceKey, chosen);
            setProjectId(chosen);
          }}
        >
          {!projectId && <option value="">选择项目</option>}
          {workspace.projects.map((p) => (
            <option key={p.id} value={p.id}>
              {projectDisplayName(p)}
              {p.role === "viewer" ? "（只读）" : ""}
            </option>
          ))}
        </select>
      </label>
      {projectId && (
        <ScopedForm
          key={projectId}
          {...{
            auth,
            workspace,
            sessionId,
            storageKey,
            projectId,
            setSubmitting,
            onStarted,
            onUncertain,
            initialSelection,
          }}
        />
      )}
      {onBack && (
        <button
          type="button"
          disabled={submitting}
          className="iw-link"
          onClick={onBack}
        >
          返回本会话调查
        </button>
      )}
    </>
  );
}

function ScopedForm({
  auth,
  workspace,
  sessionId,
  storageKey,
  projectId,
  setSubmitting,
  onStarted,
  onUncertain,
  initialSelection,
}) {
  const { identity } = auth;
  const project = workspace.projects.find((p) => p.id === projectId);
  const canCompose = Boolean(
    project &&
      project.role !== "viewer" &&
      ((identity.modelEnabled && identity.modelMode !== "manual") ||
        workspace.modelCatalog),
  );
  const load = useCallback(
    () => auth.request(sourcePath(projectId)),
    [auth, projectId],
  );
  const catalog = useRead(load, undefined, canCompose);
  const [env, setEnv] = useState("local");
  const [customEnv, setCustomEnv] = useState(null);
  const [version, setVersion] = useState("unspecified");
  const [timeStart, setTimeStart] = useState(() => localDateTime());
  const [question, setQuestion] = useState("");
  const [chosenInputs, setChosenInputs] = useState(null);
  const environment = (customEnv ?? env).trim();
  const loadBasis = useCallback(
    async () => ({
      environment,
      rows: await auth.request(
        "personal/basis?" + scoped(projectId, environment),
      ),
    }),
    [auth, projectId, environment],
  );
  const basisCatalog = useRead(
    loadBasis,
    undefined,
    canCompose && Boolean(environment),
  );
  const [memoryEnabled, setMemory] = useState(true);
  const [cooperationEnabled, setCooperation] = useState(true);
  const [routeId, setRouteId] = useState(
    workspace.modelCatalog?.defaultId ?? "",
  );
  const [period, setPeriod] = useState("");
  const [budgetYuan, setBudgetYuan] = useState("");
  const [confirmation, setConfirmation] = useState(null);
  const [selectionHint, setSelectionHint] = useState("");
  const { busy, error, act } = useAction();
  if (!project || project.role === "viewer") return <p>此项目仅可查看。</p>;
  if (!canCompose) return <p>模型未启用。可在完整工作台查看已有记录。</p>;
  if (!catalog.value)
    return <ReadState result={catalog} label="正在读取调查对象…" />;
  const environments = [
    ...new Set(["local", ...catalog.value.map((s) => s.environment)]),
  ].sort();
  const sources = catalog.value.filter(
    (s) => s.environment === environment && s.enabled,
  );
  const basisReady =
    Boolean(environment) && basisCatalog.value?.environment === environment;
  const applicable = (basisReady ? basisCatalog.value.rows : []).filter(
    (b) =>
      b.enabled && b.projectId === projectId && b.environment === environment,
  );
  const selectedInputs = snapshotInputs(
    {
      projectId,
      environment,
      repositorySourceId: project.repositorySourceId,
      useDefaults: true,
    },
    sources,
    applicable,
    chosenInputs ?? undefined,
  );
  const { sources: selected, basis: selectedBasis } = selectedInputs;
  const clearInputs = () => setChosenInputs({ sources: [], basis: [] });
  const changeInputs = (patch) =>
    setChosenInputs({ sources: selected, basis: selectedBasis, ...patch });
  const real = identity.modelMode === "real";
  const selectedRoute = workspace.modelCatalog?.routes.find(
    (r) => r.id === routeId,
  );
  const locked = busy || Boolean(confirmation);
  const titles = selected.map((s) => s.name + " · r" + s.revision).join("、");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void act(async () => {
          if (!basisReady)
            throw Error(`请先核对当前环境的「${projectNotesTitle}」。`);
          if (confirmation) {
            setSubmitting(true);
            try {
              const record = await startInvestigation(
                auth.request,
                localStorage,
                storageKey,
                confirmation,
              );
              onStarted(record);
            } catch (error) {
              if (pendingStart(localStorage, storageKey))
                onUncertain(error.message);
              throw error;
            } finally {
              setSubmitting(false);
            }
          } else {
            setConfirmation(
              buildStart(
                {
                  projectId,
                  environment,
                  version,
                  timeStart,
                  question,
                  sources: selected,
                  basis: selectedBasis,
                  routeId,
                  period,
                  budgetYuan,
                  memoryEnabled,
                  cooperationEnabled,
                },
                identity,
                workspace,
              ),
            );
          }
        });
      }}
    >
      <fieldset disabled={locked}>
        {workspace.modelCatalog && (
          <RoutePicker
            catalog={workspace.modelCatalog}
            value={routeId}
            onChange={setRouteId}
          />
        )}
        <label>
          调查问题
          <textarea
            required
            rows={2}
            maxLength={8000}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="描述要查清的问题，提交前请脱敏。"
          />
        </label>
        <button
          type="button"
          className="iw-link"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            const text = selectedQuestion(sessionId) || initialSelection;
            if (text.length > 8000)
              setSelectionHint("选区超过 8000 字，请缩小选区。");
            else if (text) {
              setQuestion(text);
              setSelectionHint("");
            } else setSelectionHint("先在本会话的消息中选中文字，再点击此处。");
          }}
        >
          使用选中文字
        </button>
        {selectionHint && <p role="status">{selectionHint}</p>}
        <div className="iw-grid">
          <label>
            环境
            <select
              value={customEnv === null ? env : ""}
              onChange={(e) => {
                const value = e.target.value;
                setEnv(value);
                setCustomEnv(value ? null : "");
                clearInputs();
              }}
            >
              {environments.map((v) => (
                <option key={v}>{v}</option>
              ))}
              <option value="">其他环境…</option>
            </select>
          </label>
          {customEnv !== null && (
            <label>
              环境名称
              <input
                required
                maxLength={120}
                value={customEnv}
                onChange={(e) => {
                  setCustomEnv(e.target.value);
                  clearInputs();
                }}
              />
            </label>
          )}
          <label>
            版本
            <input
              required
              value={version}
              maxLength={120}
              onChange={(e) => {
                setVersion(e.target.value);
                clearInputs();
              }}
            />
          </label>
          <label>
            起始时间
            <input
              required
              type="datetime-local"
              max={localDateTime()}
              value={timeStart}
              onChange={(e) => {
                setTimeStart(e.target.value);
                clearInputs();
              }}
            />
          </label>
        </div>
        <fieldset className="iw-sources" disabled={!basisReady}>
          <legend>调查对象（最多三个）</legend>
          {sources.length ? (
            sources.map((source) => {
              const checked = selected.some((s) => s.id === source.id);
              return (
                <label key={source.id}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!checked && selected.length >= 3}
                    onChange={() =>
                      changeInputs({
                        sources: checked
                          ? selected.filter((s) => s.id !== source.id)
                          : [...selected, source],
                      })
                    }
                  />
                  {source.name} · r{source.revision}
                </label>
              );
            })
          ) : (
            <p>此环境尚无已启用的调查对象。</p>
          )}
        </fieldset>
        <fieldset className="iw-sources">
          <legend>{projectNotesTitle}（最多 20 条）</legend>
          {!environment ? (
            <p>请填写环境名称。</p>
          ) : !basisReady ? (
            <ReadState result={basisCatalog} label="正在读取背景和约定…" />
          ) : applicable.length ? (
            <>
              {selectedInputs.ruleCount > 20 && (
                <p role="status">
                  已启用规则超过 20 条，请选择本次需要的规则。
                </p>
              )}
              {applicable.map((b) => {
                const checked = selectedBasis.some((item) => item.id === b.id);
                return (
                  <label key={b.id}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!checked && selectedBasis.length >= 20}
                      onChange={() =>
                        changeInputs({
                          basis: checked
                            ? selectedBasis.filter((item) => item.id !== b.id)
                            : [...selectedBasis, b],
                        })
                      }
                    />
                    {b.kind === "procedure" ? "规则" : "背景"} · {b.name} · r
                    {b.revision}
                  </label>
                );
              })}
            </>
          ) : (
            <p>此环境暂无已启用的项目背景或规则。</p>
          )}
        </fieldset>
        <div className="iw-options">
          <label>
            <input
              type="checkbox"
              checked={memoryEnabled}
              onChange={(e) => setMemory(e.target.checked)}
            />
            查阅当前项目的已确认记忆和本人全局记忆
          </label>
          <label>
            <input
              type="checkbox"
              checked={cooperationEnabled}
              onChange={(e) => setCooperation(e.target.checked)}
            />
            允许多 Agent 协作
          </label>
        </div>
        {real && !workspace.modelCatalog && (
          <div className="iw-grid">
            <label>
              已授权预算周期
              <input
                required
                value={period}
                maxLength={80}
                onChange={(e) => setPeriod(e.target.value)}
              />
            </label>
            <label>
              本次预算上限（元）
              <input
                required
                value={budgetYuan}
                maxLength={16}
                inputMode="decimal"
                onChange={(e) => setBudgetYuan(e.target.value)}
              />
            </label>
          </div>
        )}
      </fieldset>
      {confirmation && (
        <div className="iw-review">
          <strong>确认调查范围</strong>
          <p>
            {projectDisplayName(project)} · {environment} · {version} ·{" "}
            {timeStart.replace("T", " ")}
          </p>
          <p>调查对象 · {titles || "未选择"}</p>
          <p>
            {projectNotesTitle} ·{" "}
            {selectedBasis
              .map((b) => b.name + " · r" + b.revision)
              .join("、") || "未选择"}
          </p>
          <p>
            调查记忆{memoryEnabled ? "已启用" : "已关闭"} · 协作
            {cooperationEnabled ? "已启用" : "已关闭"}
          </p>
          <p>
            {workspace.modelCatalog
              ? `调查模型 · ${selectedRoute?.label} · ${selectedRoute?.currency} 计价`
              : real
                ? `真实模型 · 周期 ${period.trim()} · 累计上限 ¥${budgetYuan.trim()}`
                : "模拟模型 · 模拟额度 ¥1.00"}
          </p>
        </div>
      )}
      {error && (
        <p role="alert">
          {error}{" "}
          <button
            type="button"
            onClick={() => {
              setChosenInputs({ sources: selected, basis: selectedBasis });
              setConfirmation(null);
              catalog.refresh();
              basisCatalog.refresh();
            }}
          >
            刷新调查对象与依据
          </button>
        </p>
      )}
      {selectedInputs.changed && (
        <p role="status">部分调查对象或依据的版本已变化，请重新选择。</p>
      )}
      <div className="iw-actions">
        {confirmation && (
          <button
            disabled={busy}
            type="button"
            onClick={() => {
              setConfirmation(null);
            }}
          >
            返回修改
          </button>
        )}
        <button
          className="iw-primary"
          disabled={
            busy ||
            !basisReady ||
            !question.trim() ||
            (workspace.modelCatalog
              ? !selectedRoute?.available || !identity.modelEnabled
              : !real && !workspace.demoPeriod)
          }
        >
          {busy ? "正在提交…" : confirmation ? "确认开始调查" : "核对调查范围"}
        </button>
      </div>
      {!workspace.modelCatalog && !real && !workspace.demoPeriod && (
        <p>此账号缺少模拟预算周期。</p>
      )}
    </form>
  );
}
