import { useState } from "react";
import { api } from "./client.js";
import { memoryStatusLabel } from "./labels.js";
import type { Act, ExperienceView, InvestigationDetail } from "./types.js";

/**
 * Human confirmation of investigation experience. The outcome text is bound to
 * the report/experience version shown when typing started, so a newer version
 * cannot be confirmed with a stale verification.
 */
export function MemoryPanel({
  detail,
  busy,
  act,
  onDetail,
  onClearError,
}: {
  detail: InvestigationDetail;
  busy: boolean;
  act: Act;
  onDetail: (detail: InvestigationDetail) => void;
  onClearError: () => void;
}) {
  const id = detail.id;
  const [outcome, setOutcome] = useState(""),
    [outcomeVersion, setOutcomeVersion] = useState<ExperienceView | null>(null);
  const current = detail.experiences.find(
    (e) => e.id === detail.experienceView.experienceId,
  );
  const stale =
    outcomeVersion &&
    JSON.stringify(outcomeVersion) !== JSON.stringify(detail.experienceView);
  const reset = () => {
    setOutcome("");
    setOutcomeVersion(null);
  };
  const submit = (action: "confirm" | "retract", body: object) =>
    act(async () => {
      await api("/investigations/" + id + "/" + action, body);
      reset();
      onDetail(await api("/investigations/" + id));
    });
  return (
    <section className="memory">
      <div className="section-title">
        <h2>调查经验</h2>
        <span data-testid="memory-status">
          {memoryStatusLabel(current?.status)}
        </span>
      </div>
      <p>
        模型观察先作为草稿。只有你确认的经验才可供后续检索；撤回后停止检索，保留审计历史。
      </p>
      <label>
        人工验证结果
        <textarea
          value={outcome}
          onChange={(e) => {
            if (!outcomeVersion) setOutcomeVersion(detail.experienceView);
            setOutcome(e.target.value);
          }}
          placeholder="仅填写已验证结果、排除项与适用条件；报告假设不会自动确认为知识。"
        />
      </label>
      {stale && (
        <p role="alert">
          报告或经验已更新。当前验证结果仍绑定填写时的版本，请重新查看后填写。
        </p>
      )}
      {outcomeVersion && (
        <button
          onClick={() => {
            reset();
            onClearError();
          }}
        >
          重新查看并填写验证结果
        </button>
      )}
      <div className="actions">
        <button
          disabled={
            busy ||
            !outcome.trim() ||
            !["completed", "partial"].includes(detail.status) ||
            !detail.report.facts.length
          }
          onClick={() => submit("confirm", { outcome, ...outcomeVersion })}
        >
          确认经验
        </button>
        <button
          disabled={busy || current?.status !== "confirmed"}
          onClick={() => submit("retract", detail.experienceView)}
        >
          撤回经验
        </button>
      </div>
    </section>
  );
}
