import { useState } from "react";
import type { Scope } from "../../investigation/types.js";
import { Mark } from "./mark.js";
import { api, readUploads, UPLOAD_ACCEPT } from "./client.js";
import type { Act, ProviderInfo, UploadFile, WorkbenchState } from "./types.js";

const defaultScope: Scope = {
  project: "timeout-demo",
  environment: "test",
  version: "v42",
  timeStart: "2026-11-11T00:00:00Z",
  timeEnd: "2026-11-11T01:00:00Z",
  revision: 1,
};
const scopeFields: [keyof Scope, string][] = [
  ["project", "项目"],
  ["environment", "环境"],
  ["version", "版本"],
  ["timeStart", "开始时间（ISO）"],
  ["timeEnd", "结束时间（ISO）"],
];

/** Draft of a new investigation; owned by App so it survives browsing history. */
export function useIntakeDraft() {
  const [files, setFiles] = useState<UploadFile[]>([]),
    [scope, setScope] = useState(defaultScope),
    [question, setQuestion] = useState(
      "发布后接口超时，先核对代码变更与日志证据。",
    ),
    [budget, setBudget] = useState("100000"),
    [scenario, setScenario] = useState("normal"),
    [strategy, setStrategy] = useState("dynamic"),
    [skill, setSkill] = useState(""),
    [contextMode, setContextMode] = useState("native");
  return {
    files,
    setFiles,
    scope,
    setScope,
    question,
    setQuestion,
    budget,
    setBudget,
    scenario,
    setScenario,
    strategy,
    setStrategy,
    skill,
    setSkill,
    contextMode,
    setContextMode,
  };
}
export type IntakeDraft = ReturnType<typeof useIntakeDraft>;

export function IntakeView({
  draft,
  state,
  provider,
  ready,
  busy,
  act,
  onCreated,
}: {
  draft: IntakeDraft;
  state: WorkbenchState;
  provider: ProviderInfo;
  ready: boolean;
  busy: boolean;
  act: Act;
  onCreated: (id: string) => void;
}) {
  const d = draft;
  const create = () =>
    act(async () => {
      const r = await api<{ id: string }>("/investigations", {
        scope: d.scope,
        question: d.question,
        budget: d.budget,
        scenario: d.scenario,
        contextMode: d.contextMode,
        strategy: d.strategy,
        skillId: d.skill || undefined,
        files: d.files,
      });
      onCreated(r.id);
    });
  return (
    <section className="intake">
      <div className="section-title">
        <h2>
          <Mark />
          调查输入
        </h2>
        <button
          disabled={!ready || busy}
          onClick={() =>
            act(async () => {
              d.setFiles(
                (await api<{ files: UploadFile[] }>("/example")).files,
              );
            })
          }
        >
          载入合成示例
        </button>
      </div>
      <label className="question-field">
        调查问题
        <textarea
          value={d.question}
          onChange={(e) => d.setQuestion(e.target.value)}
          maxLength={8000}
        />
      </label>
      <div className="fields scope-fields">
        <h3>调查范围</h3>
        {scopeFields.map(([key, title]) => (
          <label key={key}>
            {title}
            <input
              value={d.scope[key]}
              onChange={(e) =>
                d.setScope({ ...d.scope, [key]: e.target.value })
              }
            />
          </label>
        ))}
      </div>
      <div className="materials">
        <div className="material-heading">
          <Mark />
          <h3>调查材料</h3>
          <span>{d.files.length} 份</span>
        </div>
        <label>
          上传日志 / 代码 / 文档
          <input
            aria-label="上传调查材料"
            type="file"
            multiple
            accept={UPLOAD_ACCEPT}
            onChange={(e) => {
              const selected = Array.from(e.target.files ?? []);
              void act(async () => d.setFiles(await readUploads(selected)));
            }}
          />
        </label>
        {!d.files.length && (
          <p className="material-empty">
            选择本地文件，或载入合成示例。
            <small>支持日志、代码差异和文本资料</small>
          </p>
        )}
        <ul>
          {d.files.map((f, i) => (
            <li key={i}>
              <span>{f.name}</span>
              <small>
                {f.kind === "code" ? "代码" : "日志或文档"} / {f.content.length}{" "}
                字符
              </small>
            </li>
          ))}
        </ul>
        <small>
          {provider.mode === "real"
            ? "先脱敏再将所选文本发送给 DeepSeek；请仅上传你有权发送的材料。"
            : "仅本地文本；先脱敏再进入模型上下文。当前不会外发。"}
        </small>
      </div>
      <div className="fields run-fields">
        <h3>执行设置</h3>
        <label>
          上下文模式
          <select
            value={d.contextMode}
            onChange={(e) => d.setContextMode(e.target.value)}
          >
            <option value="native">dsh 原生上下文</option>
            <option value="billion">billion-context 压缩与恢复</option>
          </select>
        </label>
        <label>
          调用额度（微元）
          <input
            inputMode="numeric"
            value={d.budget}
            onChange={(e) => d.setBudget(e.target.value)}
          />
        </label>
        <label>
          调度策略
          <select
            value={d.strategy}
            onChange={(e) => d.setStrategy(e.target.value)}
          >
            <option value="dynamic">动态分工与预算路由</option>
            <option value="strong-single">固定较强配置 / 单 Agent</option>
            <option value="strong-multi">固定较强配置 / 多 Agent</option>
            <option value="tiered">固定分阶段配置</option>
          </select>
        </label>
        <label>
          调查 Skill
          <select value={d.skill} onChange={(e) => d.setSkill(e.target.value)}>
            <option value="">不加载</option>
            {state.skills
              .filter((s) => s.enabled)
              .map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} / {s.version}
                </option>
              ))}
          </select>
        </label>
        {provider.mode === "demo" && (
          <label>
            模拟情景
            <select
              value={d.scenario}
              onChange={(e) => d.setScenario(e.target.value)}
            >
              <option value="normal">正常返回</option>
              <option value="slow">延迟返回（验证取消）</option>
              <option value="unknown">缺少用量（验证费用未知）</option>
            </select>
          </label>
        )}
      </div>
      <button className="primary" disabled={!ready || busy} onClick={create}>
        {busy ? "正在创建…" : "开始调查"}
      </button>
    </section>
  );
}
