import { useState } from "react";
export function ReconciliationPanel({
  id,
  api,
}: {
  id: string;
  api: (path: string, body?: unknown) => Promise<any>;
}) {
  const [charges, setCharges] = useState<any>(),
    [attempt, setAttempt] = useState(""),
    [amount, setAmount] = useState(""),
    [actor, setActor] = useState(""),
    [ref, setRef] = useState(""),
    [reason, setReason] = useState(""),
    [proposal, setProposal] = useState<any>(),
    [confirmed, setConfirmed] = useState(false),
    [error, setError] = useState("");
  async function act(f: () => Promise<void>) {
    setError("");
    try {
      await f();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <details className="reconciliation-panel">
      <summary>未知费用人工核对</summary>
      <p>
        只能依据实际账单或请求回执填写。人工声明会保留审计，不等于供应商自动核验；当前演示请仅使用明确标记的模拟回执。
      </p>
      {error && <p role="alert">{error}</p>}
      <button
        onClick={() =>
          act(async () => {
            setCharges(await api("/investigations/" + id + "/charges"));
          })
        }
      >
        读取待核对请求
      </button>
      {charges && (
        <>
          <label>
            待核对请求
            <select
              aria-label="待核对请求"
              value={attempt}
              onChange={(e) => {
                setAttempt(e.target.value);
                setProposal(undefined);
              }}
            >
              <option value="">请选择</option>
              {charges.attempts
                .filter((a: any) => a.status === "unknown")
                .map((a: any) => (
                  <option key={a.id} value={a.id}>
                    {a.id} / 预留 {a.maximum_units}
                  </option>
                ))}
            </select>
          </label>
          <div className="fields">
            <label>
              确认实际费用（微元）
              <input
                value={amount}
                onChange={(e) => {
                  setAmount(e.target.value);
                  setProposal(undefined);
                }}
                inputMode="numeric"
              />
            </label>
            <label>
              费用核对人
              <input
                value={actor}
                onChange={(e) => {
                  setActor(e.target.value);
                  setProposal(undefined);
                }}
              />
            </label>
            <label>
              账单或回执编号
              <input
                value={ref}
                onChange={(e) => {
                  setRef(e.target.value);
                  setProposal(undefined);
                }}
              />
            </label>
            <label>
              核对说明
              <input
                value={reason}
                onChange={(e) => {
                  setReason(e.target.value);
                  setProposal(undefined);
                }}
              />
            </label>
          </div>
          <button
            disabled={
              !attempt ||
              !/^\d+$/.test(amount) ||
              !actor.trim() ||
              !ref.trim() ||
              !reason.trim()
            }
            onClick={() =>
              act(async () => {
                setProposal({
                  ...(await api("/investigations/" + id + "/reconcile", {
                    attemptId: attempt,
                    actualUnits: amount,
                    currency: "CNY",
                    actor,
                    evidenceRef: ref,
                    reason,
                  })),
                  amount,
                  ref,
                });
                setConfirmed(false);
              })
            }
          >
            保存核对草稿
          </button>
          {proposal && (
            <div>
              <p>
                本次核销：{proposal.amount} 微元；依据 {proposal.ref}
                。保存草稿尚未改变未知费用。
              </p>
              <label className="review-check">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(e) => setConfirmed(e.target.checked)}
                />
                我已核对上述金额和回执
              </label>
              <button
                disabled={!confirmed || proposal.status === "applied"}
                onClick={() =>
                  act(async () => {
                    await api("/investigations/" + id + "/reconcile-apply", {
                      id: proposal.id,
                      confirmed,
                    });
                    setProposal({ ...proposal, status: "applied" });
                    setCharges(await api("/investigations/" + id + "/charges"));
                  })
                }
              >
                确认核销此请求
              </button>
              <p role="status">
                {proposal.status === "applied"
                  ? "已记录人工核销；不会自动重新调用模型。"
                  : ""}
              </p>
            </div>
          )}
          <ul>
            {charges.reconciliations.map((r: any) => (
              <li key={r.id}>
                {r.actor} / {r.actual_units} 微元 / {r.status} /{" "}
                {r.evidence_ref}
              </li>
            ))}
          </ul>
        </>
      )}
    </details>
  );
}
