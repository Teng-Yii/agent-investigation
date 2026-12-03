import type { Claim, EvidenceRef } from "../../investigation/types.js";
import { InquiryPanel } from "../inquiry-panel.js";
import { ReportReviewPanel } from "../report-review-panel.js";
import { ProvenancePanel } from "../provenance-panel.js";
import { EvidencePanel } from "../evidence-panel.js";
import { evidenceLabels, executionLabels, taskStatusLabels } from "./labels.js";
import type { InvestigationDetail, OpenEvidence } from "./types.js";

const claimSections = [
  ["facts", "材料中的观察", "证据不足，暂无可引用的观察。"],
  ["hypotheses", "待验证假设", "尚无带来源的假设。"],
] as const;

export function ReportArticle({
  detail,
  evidence,
  onEvidence,
  onCloseEvidence,
}: {
  detail: InvestigationDetail;
  evidence: OpenEvidence | null;
  onEvidence: (ref: EvidenceRef) => void;
  onCloseEvidence: () => void;
}) {
  const { report, assessment } = detail;
  return (
    <article className="report">
      <h2>调查报告</h2>
      <p className="muted">完成的是材料分析，不表示故障已经修复。</p>
      {assessment && (
        <p data-testid="analysis-assessment">
          执行：{executionLabels[assessment.execution]}；证据：
          {evidenceLabels[assessment.evidence]}
        </p>
      )}
      {detail.deadline_at && (
        <p className="muted">
          总授权时限（包括等待）：{detail.deadline_at}
          。超时后需新建调查；不会自动续期或重置额度。
        </p>
      )}
      {claimSections.map(([key, title, empty]) => (
        <section key={key}>
          <h3>{title}</h3>
          {report[key].length ? (
            report[key].map((c, i) => (
              <ClaimCard key={i} claim={c} onEvidence={onEvidence} />
            ))
          ) : (
            <p className="muted">{empty}</p>
          )}
        </section>
      ))}
      {report.missing.length > 0 && (
        <section className="gaps">
          <h3>证据不足 / 未完成原因</h3>
          <ul>
            {report.missing.map((x, i) => (
              <li key={i}>{x}</li>
            ))}
          </ul>
        </section>
      )}
      {report.conflicts.length > 0 && (
        <section className="gaps">
          <h3>尚未消解的冲突</h3>
          {report.conflicts.map((x) => (
            <p key={x}>{x}</p>
          ))}
        </section>
      )}
      <InquiryPanel report={report} onEvidence={onEvidence} />
      <ReportReviewPanel report={report} onEvidence={onEvidence} />
      <h3>下一步核查</h3>
      <ul>
        {report.nextChecks.map((x, i) => (
          <li key={i}>{x}</li>
        ))}
      </ul>
      <ProvenancePanel value={detail.provenance} />
      <EvidencePanel evidence={evidence} onClose={onCloseEvidence} />
    </article>
  );
}

function ClaimCard({
  claim: c,
  onEvidence,
}: {
  claim: Claim;
  onEvidence: (ref: EvidenceRef) => void;
}) {
  return (
    <div className="claim">
      {c.origin && (
        <p className="muted">
          {c.origin.role === "code" ? "代码" : "日志"}任务 · 分配材料：
          {c.origin.materials.join("、")}
        </p>
      )}
      <p>{c.text}</p>
      {c.reviewNote && <p className="muted">{c.reviewNote}</p>}
      <div className="citations">
        {c.evidence.map((ref, j) => (
          <button key={j} onClick={() => onEvidence(ref)}>
            查看证据 {j + 1}
          </button>
        ))}
      </div>
    </div>
  );
}

export function ExecutionAside({ detail }: { detail: InvestigationDetail }) {
  return (
    <aside className="execution">
      <h2>协作与决策</h2>
      {detail.tasks.length ? (
        detail.tasks.map((t) => (
          <div className="task" key={t.id} data-state={t.status}>
            <strong>{t.role === "code" ? "代码核查" : "日志核查"}</strong>
            <span>
              <span className="state-dot" aria-hidden="true" />
              {taskStatusLabels[t.status] ?? t.status}
            </span>
          </div>
        ))
      ) : (
        <p>本次由单 Agent 分析，或尚未开始模型调用。</p>
      )}
      <h3 className="decision-title">路由决策</h3>
      <ol className="decision-timeline">
        {detail.decisions.map((d) => (
          <li key={d.seq}>
            {d.explanation}
            <small>{d.decision.selection?.model ?? "不调用模型"}</small>
          </li>
        ))}
      </ol>
    </aside>
  );
}
