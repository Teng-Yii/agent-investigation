import type { Report, EvidenceRef } from "../investigation/types.js";
export function ReportReviewPanel({
  report,
  onEvidence,
}: {
  report: Report;
  onEvidence: (ref: EvidenceRef) => void;
}) {
  return (
    <section aria-label="角色范围与质量复核" data-testid="report-review-panel">
      {Boolean(report.localNotes?.length) && (
        <>
          <h3>角色局部核查记录</h3>
          <p>
            以下冲突、缺口和建议只针对该角色分配的材料，不代表整个调查缺少代码或日志，也不代表全局冲突已成立。
          </p>
          {report.localNotes!.map((n, i) => (
            <details key={i}>
              <summary>
                {n.role === "code" ? "代码" : "日志"}任务 · 分配材料：
                {n.materials.join("、")}
              </summary>
              {Boolean(n.conflicts?.length) && (
                <>
                  <h4>该角色的局部冲突（非全局结论）</h4>
                  <ul>
                    {n.conflicts!.map((s, j) => (
                      <li key={j}>{s}</li>
                    ))}
                  </ul>
                </>
              )}
              <h4>该角色尚未核实</h4>
              <ul>
                {n.missing.map((s, j) => (
                  <li key={j}>{s}</li>
                ))}
              </ul>
              <h4>该角色建议</h4>
              <ul>
                {n.nextChecks.map((s, j) => (
                  <li key={j}>{s}</li>
                ))}
              </ul>
            </details>
          ))}
        </>
      )}
      {Boolean(report.withheld?.length) && (
        <>
          <h3>未采用的原始判断</h3>
          <p>以下内容未被纳入观察或假设。保留原话供复核，不代表结论成立。</p>
          {report.withheld!.map((c, i) => (
            <div className="claim" key={i}>
              <p>{c.reason}</p>
              <blockquote>{c.text}</blockquote>
              {c.evidence.map((ref, j) => (
                <button key={j} onClick={() => onEvidence(ref)}>
                  核对未采用判断的引用 {j + 1}
                </button>
              ))}
            </div>
          ))}
        </>
      )}
    </section>
  );
}
