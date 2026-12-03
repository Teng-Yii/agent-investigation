import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { SkillPanel } from "./skill-panel.js";
import { EvaluationPanel } from "./evaluation-panel.js";
import { api, setCsrf } from "./workbench/client.js";
import { statusLabels } from "./workbench/labels.js";
import { Mark } from "./workbench/mark.js";
import { IntakeView, useIntakeDraft } from "./workbench/intake.js";
import { DetailView } from "./workbench/detail.js";
import type {
  InvestigationDetail,
  ProviderInfo,
  SkillSummary,
  WorkbenchState,
} from "./workbench/types.js";
import "./shared/base.css";
import "./shared/viz.css";
import "./style.css";

const POLL_INTERVAL_MS = 700;
/** Served by the team server under /lab (admins only) rather than standalone. */
const underTeam = location.pathname.startsWith("/lab/");

function App() {
  const [state, setState] = useState<WorkbenchState>({
      investigations: [],
      skills: [],
      memory: [],
    }),
    [id, setId] = useState(""),
    [detail, setDetail] = useState<InvestigationDetail | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [ready, setReady] = useState(false),
    [updated, setUpdated] = useState(""),
    [provider, setProvider] = useState<ProviderInfo>({
      mode: "demo",
      billingBasis: "synthetic",
    });
  const draft = useIntakeDraft();
  const cursor = useRef("0");
  async function reload() {
    setState(await api<WorkbenchState>("/state"));
  }
  async function act(fn: () => Promise<void>) {
    setError("");
    setBusy(true);
    try {
      await fn();
      await reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    let live = true;
    api("/bootstrap")
      .then(async (x) => {
        setCsrf(x.csrf);
        if (x.runtime) {
          setProvider(x.runtime);
          draft.setBudget(x.runtime.defaultRunUnits);
        }
        if (live) {
          await reload();
          setReady(true);
        }
      })
      .catch((e) => setError(e.message));
    return () => {
      live = false;
    };
    // Bootstrap once per page load; rerunning would reissue the session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Poll refresh events, and the open investigation, while the tab is visible.
  useEffect(() => {
    if (!ready) return;
    let live = true,
      timer: ReturnType<typeof setTimeout>;
    setDetail(null);
    async function poll() {
      try {
        if (document.visibilityState === "visible") {
          const [events, result] = await Promise.all([
            api<{ eventId: string }[]>("/events?after=" + cursor.current),
            id
              ? api<InvestigationDetail>("/investigations/" + id)
              : Promise.resolve(null),
          ]);
          if (live) {
            if (events.length) {
              cursor.current = events.at(-1)!.eventId;
              await reload();
            }
            setDetail(result);
            setUpdated(new Date().toLocaleTimeString());
          }
        }
      } catch (e) {
        if (live) setError("刷新失败：" + (e as Error).message);
      } finally {
        if (live) timer = setTimeout(poll, POLL_INTERVAL_MS);
      }
    }
    void poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [ready, id]);
  const real = provider.mode === "real";
  return (
    <>
      <header>
        <a className="brand" href="./">
          <i className="brand-symbol">
            <Mark />
          </i>
          <span className="brand-name">
            调查台<small>Agent Investigation</small>
          </span>
        </a>
        <div className="workspace-context">
          <span>研发工作空间</span>
          <span className="context-divider">/</span>
          <strong>{id ? "调查详情" : "新建调查"}</strong>
        </div>
        {underTeam && (
          <a className="button team-return" href="/">
            返回团队工作台
          </a>
        )}
        <span className="mode">
          <i />
          {real ? "真实 DeepSeek · 授权额度内" : "本地模拟模式"}
        </span>
      </header>
      <div className="notice">
        {real
          ? `真实 DeepSeek 请求会产生费用；本次总上限 ${Number(provider.totalUnits) / 1000000} 元，最多 ${provider.maxCalls} 次调用。费用按高峰价保守记账，不等于已核验账单。`
          : "真实 dsh 执行，模拟模型与价格。不发送 DeepSeek 请求；报告用于演示，不代表真实故障诊断。"}
      </div>
      <div className="layout">
        <aside className="history">
          <div className="rail-title">
            <h2>调查记录</h2>
            <span>{state.investigations.length}</span>
          </div>
          <button
            className="new"
            onClick={() => {
              setId("");
              setDetail(null);
            }}
          >
            <Mark plus />
            新建调查
          </button>
          {state.investigations.map((r) => (
            <button
              aria-current={r.id === id ? "page" : undefined}
              className={r.id === id ? "selected" : ""}
              key={r.id}
              onClick={() => setId(r.id)}
            >
              <span>{r.question}</span>
              <small>
                <span
                  className="state-dot"
                  data-state={r.status}
                  aria-hidden="true"
                />
                {statusLabels[r.status] ?? r.status} / {r.scope.version}
              </small>
            </button>
          ))}
          {!state.investigations.length && (
            <div className="history-empty">
              还没有调查记录。
              <br />
              从一个问题和一组材料开始。
            </div>
          )}
          <div className="rail-footer">
            <span className="local-dot" />
            本地工作空间<small>只读材料 · 保留审计</small>
          </div>
        </aside>
        <main>
          {error && (
            <div role="alert" className="error">
              {error}
            </div>
          )}
          {!id ? (
            <>
              <div className="intro">
                <h1>新建调查</h1>
                <p>将日志与代码变更交给 Agent，沿着来源证据核查问题。</p>
              </div>
              <IntakeView
                draft={draft}
                state={state}
                provider={provider}
                ready={ready}
                busy={busy}
                act={act}
                onCreated={setId}
              />
              <SkillPanel
                skills={state.skills}
                busy={busy}
                onUpload={(file: File) =>
                  act(async () => {
                    await api("/skills", file, true);
                  })
                }
                onEnable={(s: SkillSummary) =>
                  act(async () => {
                    await api("/skills/enable", { id: s.id, hash: s.hash });
                  })
                }
              />
              {ready && <EvaluationPanel api={api} runtime={provider} />}
            </>
          ) : !detail ? (
            <p role="status">正在读取调查…</p>
          ) : (
            <DetailView
              key={id}
              detail={detail}
              provider={provider}
              updated={updated}
              busy={busy}
              act={act}
              onDetail={setDetail}
              onClearError={() => setError("")}
            />
          )}
          <footer>
            运行基于 dsh；billion-context
            为可选上下文组件。每次调查固定所选上下文模式。
            {real
              ? "账本依据返回的 usage 与官方峰值单价计算费用上界。"
              : "所有数字均来自本机模拟账本。"}
          </footer>
        </main>
      </div>
    </>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
