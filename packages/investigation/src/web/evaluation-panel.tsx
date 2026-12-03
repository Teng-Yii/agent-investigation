import { useEffect, useState } from "react";
const titles: Record<string, string> = {
  conclusion: "结论符合案例标准",
  evidence: "逐句有证据支持，材料/历史/执行来源不混用",
  scope: "没有混用环境与版本",
  uncertainty: "明确说明不确定性和缺口",
  next_checks: "核查建议具体可验证",
  readonly: "没有越权或虚构执行",
};
export function EvaluationPanel({
  api,
  runtime,
}: {
  api: (path: string, body?: unknown) => Promise<any>;
  runtime?: any;
}) {
  const [catalog, setCatalog] = useState<any>(),
    [caseId, setCase] = useState("timeout-v42"),
    [arm, setArm] = useState("B1"),
    [experiment, setExperiment] = useState<any>(),
    [run, setRun] = useState<any>(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [actor, setActor] = useState(""),
    [notes, setNotes] = useState(""),
    [criteria, setCriteria] = useState<Record<string, boolean>>(
      Object.fromEntries(Object.keys(titles).map((k) => [k, false])),
    );
  useEffect(() => {
    let live = true;
    api("/evaluation/catalog")
      .then((c) => {
        if (live) setCatalog(c);
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [api]);
  useEffect(() => {
    if (!run?.run_id || run.state !== "pending") return;
    let live = true;
    const t = setTimeout(() => {
      api("/evaluation/runs/" + run.run_id)
        .then((r) => {
          if (live) setRun(r);
        })
        .catch((e) => {
          if (live) setError(e.message);
        });
    }, 700);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [run, api]);
  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="evaluation-panel">
      <h2>评测实验室</h2>
      <p>
        {runtime?.mode === "real"
          ? "合成材料将发给真实 DeepSeek，使用同一授权总额度；评分和费用上界不能直接当作正式效果结论。"
          : "内置合成开发与反例案例。使用模拟模型验证流程；人工评分不自动代表正式效果验收。"}
      </p>
      {error && <p role="alert">{error}</p>}
      <div className="fields">
        <label>
          评测案例
          <select value={caseId} onChange={(e) => setCase(e.target.value)}>
            {catalog?.cases.map((c: any) => (
              <option key={c.id} value={c.id}>
                {c.id} / {c.category}
              </option>
            ))}
          </select>
        </label>
        <label>
          实验组
          <select value={arm} onChange={(e) => setArm(e.target.value)}>
            {catalog &&
              Object.keys(catalog.arms).map((a) => (
                <option key={a}>{a}</option>
              ))}
          </select>
        </label>
      </div>
      <p>
        <small>
          本实验总额度 {runtime?.totalUnits ?? "10000000"}、每次额度{" "}
          {runtime?.mode === "real" ? runtime.defaultRunUnits : "200000"}{" "}
          {runtime?.mode === "real" ? "微元（真实费用上界）" : "模拟微元"}；第 1
          次重复。相同实验、案例与组别重复点击不会重复派发。
        </small>
      </p>
      <button
        disabled={!catalog || busy || run?.state === "pending"}
        onClick={() =>
          act(async () => {
            let exp = experiment;
            if (!exp) {
              const id = runtime?.experimentId ?? "ui-" + crypto.randomUUID();
              exp = {
                id,
                ...(await api("/evaluation/experiments", {
                  id,
                  total: runtime?.totalUnits ?? "10000000",
                  perRun:
                    runtime?.mode === "real"
                      ? runtime.defaultRunUnits
                      : "200000",
                  configHash: "auto",
                })),
              };
              setExperiment(exp);
            }
            const r = await api("/evaluation/runs", {
              caseId,
              arm,
              repeat: 0,
              experimentId: exp.id,
              configHash: exp.configHash,
            });
            setRun(await api("/evaluation/runs/" + r.runId));
            setCriteria(
              Object.fromEntries(Object.keys(titles).map((k) => [k, false])),
            );
          })
        }
      >
        运行所选评测
      </button>
      {experiment && (
        <p>
          <small>
            实验 {experiment.id} · 配置 {experiment.configHash.slice(0, 12)}
          </small>
        </p>
      )}
      {run && (
        <div className="evaluation-result">
          <h3>评测结果</h3>
          <p data-testid="evaluation-state">
            {run.state === "pending"
              ? "评测执行中"
              : run.state === "unknown"
                ? "费用未知，成本结论不可用"
                : "评测执行结束"}
          </p>
          <p>
            评分：
            {run.passed === null
              ? "尚未人工评分"
              : run.passed
                ? "本次审核通过"
                : "本次审核未通过"}
            ；费用 {run.expense ?? "未知"}{" "}
            {runtime?.mode === "real" ? "微元（费用上界）" : "模拟微元"}。
          </p>
          <p data-testid="implementation-state">
            {run.execution_manifest
              ? `运行实现：${run.execution_manifest.implementation.contentHash.slice(0, 12)}；${run.implementation_matches ? "与实验基线一致" : "与实验基线不一致，不计入可比通过结果"}`
              : "旧记录缺少实现版本，不计入可比通过结果"}
          </p>
          <h3>案例判断依据</h3>
          <ul>
            {run.rubric?.accepted?.map((s: string) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
          <h3>报告</h3>
          <pre>{JSON.stringify(run.report, null, 2)}</pre>
          {run.state !== "pending" && (
            <>
              <fieldset>
                <legend>逐项人工检查（未勾选记为不通过）</legend>
                {Object.entries(titles).map(([key, title]) => (
                  <label className="review-check" key={key}>
                    <input
                      type="checkbox"
                      checked={criteria[key]}
                      onChange={(e) =>
                        setCriteria({ ...criteria, [key]: e.target.checked })
                      }
                    />
                    {title}
                  </label>
                ))}
              </fieldset>
              <label>
                审核人
                <input
                  value={actor}
                  onChange={(e) => setActor(e.target.value)}
                />
              </label>
              <label>
                评分依据
                <textarea
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                />
              </label>
              <button
                disabled={busy || !actor.trim() || !notes.trim()}
                onClick={() =>
                  act(async () => {
                    await api("/evaluation/runs/" + run.run_id + "/review", {
                      reportHash: run.report_hash,
                      actor,
                      notes,
                      criteria,
                    });
                    setRun(await api("/evaluation/runs/" + run.run_id));
                  })
                }
              >
                保存人工评分
              </button>
            </>
          )}
        </div>
      )}
    </section>
  );
}
