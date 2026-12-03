import { useState } from "react";
import type { EvidenceRef } from "../../investigation/types.js";
import { BudgetPanel } from "../budget-panel.js";
import { ReconciliationPanel } from "../reconciliation-panel.js";
import { api } from "./client.js";
import {
  investigationProgress,
  investigationSteps,
  statusLabels,
} from "./labels.js";
import { LifecycleTrack } from "../shared/viz.js";
import { ReportArticle, ExecutionAside } from "./report.js";
import { SteeringPanel } from "./steering.js";
import { MemoryPanel } from "./memory.js";
import type {
  Act,
  InvestigationDetail,
  OpenEvidence,
  ProviderInfo,
} from "./types.js";

/** One investigation. Mount with key={id} so per-investigation drafts reset. */
export function DetailView({
  detail,
  provider,
  updated,
  busy,
  act,
  onDetail,
  onClearError,
}: {
  detail: InvestigationDetail;
  provider: ProviderInfo;
  updated: string;
  busy: boolean;
  act: Act;
  onDetail: (detail: InvestigationDetail) => void;
  onClearError: () => void;
}) {
  const id = detail.id;
  const [evidence, setEvidence] = useState<OpenEvidence | null>(null);
  const openEvidence = (ref: EvidenceRef) =>
    void act(async () =>
      setEvidence({
        ...(await api<{ text: string }>("/investigations/" + id + "/evidence", {
          ref,
        })),
        ref,
      }),
    );
  const input = (kind: string, payload: unknown) =>
    act(async () => {
      await api("/investigations/" + id + "/input", { kind, payload });
      onDetail(await api("/investigations/" + id));
    });
  const progress = investigationProgress(detail.status);
  return (
    <>
      <div className="report-heading">
        <div>
          <small>
            项目 {detail.scope.project} / 环境 {detail.scope.environment} / 版本{" "}
            {detail.scope.version}
          </small>
          <h1>{detail.question}</h1>
        </div>
        <span
          className={"status " + detail.status}
          data-state={detail.status}
          data-testid="investigation-status"
          role="status"
        >
          {statusLabels[detail.status] ?? detail.status}
        </span>
      </div>
      <LifecycleTrack
        label="调查进度"
        steps={investigationSteps}
        current={progress.current}
        tone={progress.tone}
        note={progress.note}
      />
      <div className="section-title">
        <small>
          最近读取 {updated} · 范围修订 {detail.scope.revision} ·{" "}
          {detail.context_mode === "billion"
            ? "billion-context"
            : "dsh 原生上下文"}
        </small>
        <div className="actions">
          <a
            className="button"
            href={"api/investigations/" + id + "/report"}
            download="investigation-report.md"
          >
            导出报告
          </a>
          {["running", "queued"].includes(detail.status) && (
            <button disabled={busy} onClick={() => input("cancel", {})}>
              取消调查
            </button>
          )}
        </div>
      </div>
      <BudgetPanel budget={detail.budget} real={provider.mode === "real"} />
      {provider.mode === "demo" ? (
        <ReconciliationPanel id={id} api={api} />
      ) : (
        <p className="muted">
          真实未知费用保持预留，等待可核实的供应商账单；不能用模拟核销释放。
        </p>
      )}
      <div className="report-grid">
        <ReportArticle
          detail={detail}
          evidence={evidence}
          onEvidence={openEvidence}
          onCloseEvidence={() => setEvidence(null)}
        />
        <ExecutionAside detail={detail} />
      </div>
      <SteeringPanel
        detail={detail}
        busy={busy}
        act={act}
        input={input}
        defaultBudget={provider.defaultRunUnits ?? "200000"}
        onDetail={onDetail}
      />
      <MemoryPanel
        detail={detail}
        busy={busy}
        act={act}
        onDetail={onDetail}
        onClearError={onClearError}
      />
    </>
  );
}
