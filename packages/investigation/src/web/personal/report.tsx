import type { Claim, EvidenceRef, Report } from "../../investigation/types.js";
import type { TaskRow } from "../../tasks/types.js";
import { renderReport } from "../../report/render.js";
import {
  reviewDirectionLabels,
  reviewDirections,
} from "../../report/relations.js";
import { ProvenancePanel } from "../provenance-panel.js";
import type { Incident } from "../team/client.js";
import { BillingPanel } from "./billing-view.js";
import { reportOverview } from "../shared/report-summary.js";
import { isRunning, statusLabel, type RunDetail } from "./api.js";
import { Icon } from "./primitives.js";

const roleLabels = {
  code: "代码 Agent",
  log: "日志 Agent",
  history: "历史 Agent",
};

export function Activity({
  run,
  tasks,
  taskError,
  onReload,
}: {
  run: RunDetail;
  tasks: TaskRow[];
  taskError?: string;
  onReload: () => void;
}) {
  const running = isRunning(run.status);
  return (
    <details className="activity">
      <summary>
        {running ? (
          <span className="spinner" aria-hidden="true" />
        ) : (
          <Icon name={run.status === "cancelled" ? "stop" : "clock"} />
        )}
        <span>{running ? statusLabel(run.status) : "查看调查过程"}</span>
        {!running && (
          <span className="activity-summary-status">
            {statusLabel(run.status)}
          </span>
        )}
      </summary>
      <div className="activity-detail">
        <p className="helper">以下来自后端任务和会话记录。协作按需运行。</p>
        {taskError && (
          <p className="form-error" role="alert">
            {taskError}{" "}
            <button className="text-button" onClick={onReload}>
              重试读取
            </button>
          </p>
        )}
        {!taskError && tasks.length === 0 && (
          <p className="helper">目前没有协作任务记录。</p>
        )}
        {tasks.length > 0 && (
          <ul className="activity-list">
            {tasks.map((task) => (
              <li key={task.id}>
                <Icon name={task.status === "succeeded" ? "check" : "clock"} />
                <span>
                  <strong>{roleLabels[task.role]}</strong> ·{" "}
                  {statusLabel(task.status)} · 范围 r{task.scope_revision}
                </span>
              </li>
            ))}
          </ul>
        )}
        <ProvenancePanel value={run.provenance} />
      </div>
    </details>
  );
}

function Claims({
  type,
  rows,
  cite,
}: {
  type: "facts" | "hypotheses";
  rows: Claim[];
  cite: (ref: EvidenceRef) => React.ReactNode;
}) {
  if (!rows.length) return null;
  const observations = type === "facts";
  return (
    <section className="findings">
      <h3>{observations ? "材料观察" : "待验证假设"}</h3>
      {rows.map((row, index) => (
        <div className="finding" key={index}>
          <Icon name={observations ? "check" : "search"} />
          <div>
            <span>{row.text}</span>
            {row.evidence.map(cite)}
            {row.reviewNote && <p className="helper">{row.reviewNote}</p>}
            {row.origin && (
              <p className="helper">
                {roleLabels[row.origin.role]} 局部观察 ·{" "}
                {row.origin.materials.join("、")}
              </p>
            )}
          </div>
        </div>
      ))}
    </section>
  );
}

export function ReportBody({
  report,
  materials,
  onEvidence,
}: {
  report: Report;
  materials: Incident["materials"];
  onEvidence: (ref: EvidenceRef) => void;
}) {
  const cite = (ref: EvidenceRef, index = 0) => {
    const name =
      materials.find(({ id }) => id === ref.materialId)?.name ?? "材料";
    const span =
      ref.startLine === ref.endLine
        ? ref.startLine
        : `${ref.startLine}–${ref.endLine}`;
    const label = `${name}:${span}`;
    return (
      <button
        type="button"
        className="citation"
        key={`${ref.materialId}:${ref.startLine}:${index}`}
        aria-label={`查看引用：${label}`}
        onClick={() => onEvidence(ref)}
      >
        {label}
      </button>
    );
  };
  return (
    <>
      <Claims type="facts" rows={report.facts} cite={cite} />
      <Claims type="hypotheses" rows={report.hypotheses} cite={cite} />
      {report.conflicts.length > 0 && (
        <section className="open-question">
          <h3>证据存在冲突</h3>
          <ul>
            {report.conflicts.map((text, i) => (
              <li key={i}>{text}</li>
            ))}
          </ul>
        </section>
      )}
      {(report.missing.length > 0 || report.nextChecks.length > 0) && (
        <section className="open-question">
          <h3>下一步需要什么证据？</h3>
          {report.missing.map((text, i) => (
            <p key={i}>{text}</p>
          ))}
          {report.nextChecks.length > 0 && (
            <ul>
              {report.nextChecks.map((text, i) => (
                <li key={i}>{text}</li>
              ))}
            </ul>
          )}
        </section>
      )}
      {Boolean(report.failures?.length) && (
        <details className="subtle-section">
          <summary>未完成的执行环节（{report.failures?.length}）</summary>
          <ul>
            {report.failures?.map((failure, i) => (
              <li key={i}>
                {failure.role} · {failure.stage}
                {failure.issues.map((issue, j) => (
                  <div key={j}>
                    <p>{issue.message}</p>
                    <small>
                      {issue.code}
                      {issue.path ? ` · ${issue.path}` : ""}
                    </small>
                  </div>
                ))}
                <small>
                  {failure.repairAttempted ? "已尝试修正" : "未尝试修正"}
                </small>
              </li>
            ))}
          </ul>
        </details>
      )}
      {Boolean(report.hypothesisReviews?.length) && (
        <details className="subtle-section">
          <summary>模型交叉评议（待人工核实）</summary>
          {report.inquiry?.note && <p>{report.inquiry.note}</p>}
          <ul>
            {report.hypothesisReviews?.map((review) => (
              <li key={review.targetId}>
                <strong>
                  {report.inquiry?.targets.find(
                    (target) => target.id === review.targetId,
                  )?.text ?? review.targetId}
                </strong>
                <p>
                  {
                    {
                      supported: "模型支持",
                      contradicted: "模型反证",
                      unresolved: "未决",
                    }[review.verdict]
                  }{" "}
                  · {review.nextCheck}
                </p>
                <ul>
                  {reviewDirections.flatMap((direction) =>
                    (review[direction] ?? []).map((evidence, i) => (
                      <li key={`${direction}:${i}`}>
                        {reviewDirectionLabels[direction]}：{evidence.quote}
                        {evidence.reason && ` · ${evidence.reason}`}
                        {cite(evidence.ref)}
                      </li>
                    )),
                  )}
                </ul>
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

export function RunResult({
  run,
  materials,
  onEvidence,
  onRemember,
}: {
  run: RunDetail;
  materials: Incident["materials"];
  onEvidence: (ref: EvidenceRef) => void;
  onRemember?: () => void;
}) {
  const running = isRunning(run.status);
  const history = run.history ?? [];
  const notes = run.notes ?? [];
  const exportReport = () => {
    const url = URL.createObjectURL(
      new Blob([renderReport(run)], { type: "text/plain;charset=utf-8" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = `调查-${run.id}.txt`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };
  return (
    <>
      {running ? (
        <p className="running-note" role="status">
          调查正在执行，已提交的材料和历史报告已保留。
        </p>
      ) : (
        <>
          <h2 className="result-lead">{reportOverview(run)}</h2>
          {run.status === "cancelled" && (
            <p className="result-copy">
              已停止本次调查。问题、已保存的材料和既有报告仍可查看。
            </p>
          )}
          <ReportBody
            report={run.report}
            materials={materials}
            onEvidence={onEvidence}
          />
        </>
      )}
      <BillingPanel run={run} detailed />
      {notes.length > 0 && (
        <details className="subtle-section">
          <summary>已保存的追问（{notes.length}）</summary>
          <ul>
            {notes.map((note) => (
              <li key={note.id}>
                <small>
                  范围修订 {note.scopeRevision} ·{" "}
                  {new Date(note.created_at).toLocaleString()}
                </small>
                <p className="preserve-text">{note.text}</p>
              </li>
            ))}
          </ul>
        </details>
      )}
      {history.length > 0 && (
        <details className="subtle-section">
          <summary>历史结果（{history.length}）</summary>
          {history.map((entry) => (
            <details className="historical-result" key={entry.run_key}>
              <summary>
                范围修订 {entry.scope_revision} · {statusLabel(entry.status)}
              </summary>
              {entry.sourceAvailable === false ? (
                <p>历史来源已撤回或校验失效。</p>
              ) : (
                <ReportBody
                  report={entry.report}
                  materials={materials}
                  onEvidence={onEvidence}
                />
              )}
            </details>
          ))}
        </details>
      )}
      {!running && (
        <div className="result-actions">
          {onRemember && (
            <button className="next-action" type="button" onClick={onRemember}>
              <Icon name="plus" />
              存为调查记忆
            </button>
          )}
          <button className="text-button" type="button" onClick={exportReport}>
            导出当前报告
          </button>
        </div>
      )}
    </>
  );
}
