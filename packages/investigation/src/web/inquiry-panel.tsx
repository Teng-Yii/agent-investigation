import {
  reviewDirections,
  reviewDirectionLabels,
} from "../report/relations.js";
import type { Report, EvidenceRef } from "../investigation/types.js";
export function InquiryPanel({
  report,
  onEvidence,
}: {
  report: Report;
  onEvidence: (ref: EvidenceRef) => void;
}) {
  if (!report.inquiry) return null;
  const labels = {
    supported: "模型提出支持",
    contradicted: "模型提出反证",
    unresolved: "待核实",
  };
  return (
    <section data-testid="inquiry-panel">
      <h3>假设、证据与下一步</h3>
      <p>调查问题：{report.inquiry.goal}</p>
      <p>{report.inquiry.note}</p>
      {report.inquiry.omittedTargets > 0 && (
        <p>
          还有 {report.inquiry.omittedTargets}{" "}
          条候选未进入本轮评议，原始角色报告仍保留。
        </p>
      )}
      {report.inquiry.targets.map((t) => {
        const r = report.hypothesisReviews?.find((r) => r.targetId === t.id);
        return (
          <div className="claim" key={t.id}>
            <h4>
              {t.id} · {t.role === "code" ? "代码" : "日志"}候选
            </h4>
            <p>{t.text}</p>
            <p>{r ? labels[r.verdict] : "尚未完成评议"}；不等于已确认根因。</p>
            {r &&
              reviewDirections.map((k) => (
                <div key={k}>
                  <strong>{reviewDirectionLabels[k]}</strong>
                  {r[k]?.length ? (
                    r[k]!.map((q, i) => (
                      <blockquote key={i}>
                        {q.quote}
                        <p>
                          {q.reason
                            ? "关系说明：" + q.reason
                            : "历史引文未提供分类说明，需人工核对。"}
                        </p>
                        <button onClick={() => onEvidence(q.ref)}>
                          核对
                          {k === "support"
                            ? "支持"
                            : k === "against"
                              ? "反证"
                              : k === "context"
                                ? "背景"
                                : "缺口"}
                          引用 {i + 1}
                        </button>
                      </blockquote>
                    ))
                  ) : (
                    <p>未提供</p>
                  )}
                </div>
              ))}
            <p>下一验证动作：{r?.nextCheck ?? "补充核查后再评议"}</p>
          </div>
        );
      })}
    </section>
  );
}
