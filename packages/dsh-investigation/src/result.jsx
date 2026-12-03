import { BillingPanel } from "../../investigation/src/web/personal/billing-view.tsx";
import React, { useCallback, useState } from "react";
import {
  canResume,
  continuationBlock,
  isRunning,
  runPath,
  statusLabel,
} from "../../investigation/src/web/personal/api.ts";
import { resolveFactCitation } from "../../investigation/src/web/personal/report-link.ts";
import { continueInvestigation, workbenchUrl } from "./workbench.js";
import { ReadState, useRead, useAction } from "./controls.jsx";

export function ResultSummary({ run, recordUrl }) {
  const report = run.report;
  if (!report || isRunning(run.status) || run.status === "created") return null;
  const facts = (report.facts ?? [])
    .map((claim, factIndex) => ({
      factIndex,
      text: claim.text,
      evidence: (claim.evidence ?? [])
        .map((ref, refIndex) => ({ ref, refIndex }))
        .filter(({ refIndex }) =>
          resolveFactCitation(run, run.id, {
            scope: run.scope?.revision,
            fact: factIndex,
            ref: refIndex,
          }),
        ),
    }))
    .filter((c) => c.text && c.evidence.length)
    .slice(0, 3);
  const gap =
    report.missing?.[0] || report.nextChecks?.[0] || report.conflicts?.[0];
  return (
    <div className="iw-result">
      <strong>有引用的发现</strong>
      {facts.length ? (
        <ul>
          {facts.map((fact, i) => (
            <li key={i}>
              {fact.text}
              {fact.evidence.map(({ ref, refIndex }) => (
                <small key={refIndex}>
                  <a
                    href={
                      recordUrl +
                      "?" +
                      new URLSearchParams({
                        scope: String(run.scope.revision),
                        fact: String(fact.factIndex),
                        ref: String(refIndex),
                      })
                    }
                    title={"材料 " + ref.materialId}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    证据 {refIndex + 1} · r{ref.revision} ·{" "}
                    {ref.startLine === ref.endLine
                      ? `L${ref.startLine}`
                      : `L${ref.startLine}–L${ref.endLine}`}
                  </a>
                </small>
              ))}
            </li>
          ))}
        </ul>
      ) : (
        <p>当前报告尚无附材料引用的事实。</p>
      )}
      {gap && (
        <p>
          <strong>待核实</strong> · {gap}
        </p>
      )}
    </div>
  );
}

const pending = (run) => isRunning(run.status) || run.status === "created";

export function BoundResult({
  auth,
  record,
  storageKey,
  workspace,
  onNew,
  onPick,
  opened,
}) {
  const load = useCallback(
    () => auth.request(runPath(record.incidentId, record.runId)),
    [auth, record],
  );
  const result = useRead(load, pending, opened);
  const run = result.value;
  const [question, setQuestion] = useState("");
  const [confirmation, setConfirmation] = useState(null);
  const { busy, error, act } = useAction();
  const project = workspace.projects.find((p) => p.id === record.projectId);
  const blockReason = run && continuationBlock(workspace.modelCatalog, run);
  const writable =
    project &&
    project.role !== "viewer" &&
    !blockReason &&
    auth.identity.modelEnabled &&
    auth.identity.modelMode !== "manual";
  const review =
    run && confirmation?.revision === run.scope?.revision ? confirmation : null;
  return (
    <>
      <div className="iw-line">
        <strong>本会话的调查</strong>
        <a
          href={workbenchUrl(auth.origin, record)}
          rel="noopener noreferrer"
          target="_blank"
          aria-label="打开完整工作台"
        >
          打开完整工作台 ↗
        </a>
      </div>
      {run ? (
        <>
          <p className="iw-title">{run.question}</p>
          {(run.routeLabel || run.routeId) && (
            <small>调查模型 · {run.routeLabel || run.routeId}</small>
          )}
          <p role="status">
            {statusLabel(run.status)}
            {run.scope &&
              ` · ${run.scope.environment} · 范围 r${run.scope.revision}`}
          </p>
          {run.scope && (
            <ResultSummary
              run={run}
              recordUrl={workbenchUrl(auth.origin, record)}
            />
          )}
          {(!pending(run) || run.billing?.total.calls > 0) && (
            <BillingPanel run={run} />
          )}
          {project?.role !== "viewer" &&
            canResume(run.status) &&
            blockReason && <p>{blockReason}</p>}
          {run.scope && canResume(run.status) && writable && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!review) {
                  setConfirmation({
                    revision: run.scope.revision,
                    question: question.trim(),
                  });
                  return;
                }
                void act(async () => {
                  await continueInvestigation(
                    auth.request,
                    localStorage,
                    storageKey,
                    record,
                    review.revision,
                    review.question,
                  );
                  setQuestion("");
                  setConfirmation(null);
                  result.refresh();
                });
              }}
            >
              <label>
                继续追问
                <textarea
                  required
                  maxLength={8000}
                  rows={2}
                  value={question}
                  readOnly={!!review}
                  onChange={(e) => setQuestion(e.target.value)}
                />
              </label>
              {review && (
                <p>
                  将续查范围 r{review.revision}{" "}
                  的同一条记录，沿用原数据源和累计预算。本轮最多 5 分钟。
                  {run.budgetIsSynthetic
                    ? "使用模拟额度。"
                    : "会调用真实模型并计费。"}
                </p>
              )}
              <div className="iw-actions">
                {review && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirmation(null)}
                  >
                    返回修改
                  </button>
                )}
                <button
                  className="iw-primary"
                  disabled={busy || !question.trim()}
                >
                  {busy ? "正在提交…" : review ? "确认继续调查" : "核对追问"}
                </button>
              </div>
            </form>
          )}
        </>
      ) : (
        <ReadState result={result} label="正在读取调查…" />
      )}
      {error && (
        <p role="alert">
          {error}{" "}
          <button
            type="button"
            onClick={() => {
              setConfirmation(null);
              result.refresh();
            }}
          >
            刷新调查
          </button>
        </p>
      )}
      <div className="iw-options">
        <button
          type="button"
          disabled={busy}
          className="iw-link"
          onClick={result.refresh}
        >
          刷新结果
        </button>
        <button
          type="button"
          disabled={busy}
          className="iw-link"
          onClick={onNew}
        >
          新建调查
        </button>
        <button
          type="button"
          disabled={busy}
          className="iw-link"
          onClick={onPick}
        >
          接续已有调查
        </button>
      </div>
    </>
  );
}
