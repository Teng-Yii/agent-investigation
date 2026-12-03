import type { EvidenceProvenance } from "../report/provenance.js";
const stateLabel = {
  returned: "收到返回（不代表业务成功）",
  error: "工具报错",
  "no-result": "尚无返回记录",
};
export function ProvenancePanel({ value }: { value?: EvidenceProvenance }) {
  return (
    <section data-testid="provenance-panel" aria-label="依据来源">
      <h3>依据来源</h3>
      <p>
        材料引用可逐项核对；每句话是否得到引用支持，尚未审核。历史线索与工具记录不替代材料证据。
      </p>
      {!value ? (
        <p>尚未提供依据记录。</p>
      ) : (
        <>
          {value.incomplete && (
            <p role="status">
              依据记录不完整或范围已变化，不能据此断言未执行。
            </p>
          )}
          <h4>历史线索</h4>
          <p className="muted">
            下列经验曾被检索或读取返回，不等于被采用，也不证明本次结论。
          </p>
          {value.memories.length ? (
            <ul>
              {value.memories.map((m) => (
                <li key={m.id + ":" + m.revision}>
                  {m.id} · 版本 {m.revision} ·{" "}
                  {m.usable ? "当前可用" : "已失效，不得复用"}
                </li>
              ))}
            </ul>
          ) : (
            !value.globalMethods && <p>未找到当前范围的历史返回绑定。</p>
          )}
          {value.globalMethods && (
            <p>
              本轮返回 {value.globalMethods.returned} 条全局方法，其中{" "}
              {value.globalMethods.usable} 条当前可用。
            </p>
          )}
          <h4>工具执行记录</h4>
          <p className="muted">
            来源为后端绑定的
            Session。仅有末页或成功返回，不能证明全文已拼接或故障已修复。
          </p>
          {!value.sessions.length && (
            <p>未找到当前范围的 Session 记录，不等于未执行。</p>
          )}
          {value.sessions.map((s) => (
            <details key={s.id}>
              <summary>
                会话 {s.id} ·{" "}
                {s.available ? s.tools.length + " 条调用" : "记录不可读"}
              </summary>
              <ul>
                {s.tools.map((t) => (
                  <li key={t.callSeq}>
                    {t.tool} · {stateLabel[t.state]} · 事件 {t.callSeq} →{" "}
                    {t.resultSeq ?? "未返回"}
                  </li>
                ))}
              </ul>
            </details>
          ))}
        </>
      )}
    </section>
  );
}
