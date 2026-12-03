import { useState } from "react";
import { GlobalMemoryEditor } from "./global-memory.js";
import { api } from "../team/client.js";
import {
  scoped,
  errorMessage,
  projectNotesTitle,
  type BasisRecord,
  type MemoryRecord,
  type MemoryPreview,
} from "./api.js";
import {
  field,
  FieldArea,
  Form,
  FormText,
  Icon,
  Modal,
  Submit,
  useResource,
} from "./primitives.js";

type ResourceScope = {
  projectId: string;
  environment: string;
  canWrite: boolean;
  onClose: () => void;
};

const scopeNote = (environment: string) => `当前项目 · ${environment}`;
const basisLabels = { context: "背景说明", procedure: "排查约定" };

export function BasisDialog({
  projectId,
  environment,
  canWrite,
  onClose,
  selected,
  onSelection,
  maxSelected = 20,
}: ResourceScope & {
  selected: BasisRecord[];
  onSelection?: (selected: BasisRecord[]) => void;
  maxSelected?: number;
}) {
  const [revision, setRevision] = useState(0);
  const [editing, setEditing] = useState<BasisRecord | "new">();
  const path = `personal/basis?${scoped(projectId, environment)}`;
  const records = useResource<BasisRecord[]>(path, revision);
  const item = editing === "new" ? undefined : editing;
  return (
    <Modal title={projectNotesTitle} onClose={onClose}>
      <p className="modal-intro">
        {scopeNote(environment)}
        。在这里补充代码仓库里看不到的信息，例如业务流程、线上部署差异，或团队约定的排查顺序。每次调查使用所选版本，具体结论仍需用本次证据核实。
      </p>
      {records?.error && (
        <p className="form-error" role="alert">
          {records.error}
        </p>
      )}
      {!records && (
        <p className="helper" role="status">
          正在读取背景和约定…
        </p>
      )}
      {records?.value?.length === 0 && !editing && (
        <p className="helper">还没有补充背景或排查约定。</p>
      )}
      {onSelection && selected.length >= maxSelected && (
        <p className="helper">
          资料和背景、规则合计最多 20 份。取消一项后可以更换。
        </p>
      )}
      {!editing &&
        records?.value?.map((row) => {
          const checked = selected.some(
            (r) => r.id === row.id && r.revision === row.revision,
          );
          return (
            <section className="connection" key={row.id}>
              <div className="connection-title">
                <Icon name="file" />
                <strong>{row.name}</strong>
                <span className="small-tag">
                  r{row.revision} · {row.enabled ? "已启用" : "已停用"}
                </span>
              </div>
              <p>{basisLabels[row.kind]}</p>
              <details className="resource-detail">
                <summary>查看内容</summary>
                <div className="preserve-text">{row.content}</div>
              </details>
              {onSelection && row.enabled && (
                <label>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!checked && selected.length >= maxSelected}
                    onChange={(e) => {
                      const others = selected.filter(
                        (record) => record.id !== row.id,
                      );
                      onSelection(e.target.checked ? [...others, row] : others);
                    }}
                  />
                  本次使用：{row.name}
                </label>
              )}
              {canWrite && (
                <button className="text-button" onClick={() => setEditing(row)}>
                  编辑：{row.name}
                </button>
              )}
            </section>
          );
        })}
      {editing && (
        <Form
          key={item?.id ?? "new"}
          onSubmit={async (data) => {
            await api<BasisRecord>("personal/basis", {
              projectId,
              environment,
              id: item?.id,
              revision: item?.revision,
              name: field(data, "name"),
              content: field(data, "content"),
              kind: field(data, "kind"),
              enabled: data.get("enabled") === "on",
            });
            if (item)
              onSelection?.(selected.filter((row) => row.id !== item.id));
            setRevision((value) => value + 1);
            setEditing(undefined);
          }}
        >
          <FormText
            label="名称"
            name="name"
            initial={item?.name}
            maxLength={120}
          />
          <label className="field">
            类型
            <select name="kind" defaultValue={item?.kind ?? "context"}>
              <option value="context">{basisLabels.context}</option>
              <option value="procedure">{basisLabels.procedure}</option>
            </select>
          </label>
          <FieldArea
            name="content"
            label="内容"
            initial={item?.content}
            maxLength={12000}
            placeholder="例如：生产环境的超时值由配置中心下发。排查超时时，先核对当时生效的配置。"
          />
          <label className="opt-in">
            <input
              type="checkbox"
              name="enabled"
              defaultChecked={item?.enabled ?? true}
            />
            启用此条目
          </label>
          <div className="modal-actions">
            <button
              type="button"
              className="soft-button"
              onClick={() => setEditing(undefined)}
            >
              返回
            </button>
            <Submit>保存</Submit>
          </div>
        </Form>
      )}
      {!editing && (
        <div className="modal-actions">
          {canWrite && (
            <button className="soft-button" onClick={() => setEditing("new")}>
              <Icon name="plus" />
              添加背景或约定
            </button>
          )}
          <button className="primary" onClick={onClose}>
            完成
          </button>
        </div>
      )}
    </Modal>
  );
}

export function MemoryDialog({
  projectId,
  environment,
  canWrite,
  onClose,
  onChanged,
}: ResourceScope & { onChanged: () => void }) {
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState("");
  const [retracting, setRetracting] = useState<MemoryRecord>();
  const [promoting, setPromoting] = useState<MemoryRecord>();
  const [promotionNotice, setPromotionNotice] = useState("");
  const records = useResource<MemoryRecord[]>(
    `personal/memory?${scoped(projectId, environment)}`,
    revision,
  );
  const search = query.trim().toLocaleLowerCase();
  const filtered = records?.value?.filter((record) =>
    [record.summary, record.outcome ?? ""].some((text) =>
      text.toLocaleLowerCase().includes(search),
    ),
  );
  if (promoting)
    return (
      <GlobalMemoryEditor
        source={{
          projectId,
          environment,
          experienceId: promoting.id,
          revision: promoting.revision,
        }}
        onClose={() => setPromoting(undefined)}
        onSaved={() => {
          setPromoting(undefined);
          setPromotionNotice("已提升为全局记忆，可在设置中查看。");
          onChanged();
        }}
      />
    );
  return (
    <Modal title="项目记忆" onClose={onClose}>
      {promotionNotice && (
        <p role="status" className="helper">
          {promotionNotice}
        </p>
      )}
      <p className="modal-intro">
        {scopeNote(environment)}
        。历史经验来自人工核实；重新调查同类问题时仍需核对当前证据。
      </p>
      {records?.error && (
        <p className="form-error" role="alert">
          {records.error}
        </p>
      )}
      {!records && (
        <p className="helper" role="status">
          正在读取记忆…
        </p>
      )}
      {records?.value && (
        <label className="field">
          搜索经验
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="输入关键词"
          />
        </label>
      )}
      {filtered?.length === 0 && (
        <p className="helper">
          {search
            ? "没有匹配的历史经验。"
            : "暂无调查记忆。可从调查报告中保存人工核实的结果。"}
        </p>
      )}
      {filtered?.map((record) => (
        <section className="connection" key={record.id}>
          <div className="connection-title">
            <Icon name="clock" />
            <strong>项目经验</strong>
            <span className="small-tag">
              {record.usable
                ? "当前可用"
                : record.status === "retracted"
                  ? "已撤回"
                  : "不可复用"}
            </span>
          </div>
          <div className="memory-copy preserve-text">{record.summary}</div>
          <div className="memory-outcome preserve-text">
            <strong>人工核实：</strong>
            {record.outcome || "尚未确认"}
          </div>
          <p>
            报告修订 {record.reportRevision} · 记忆 r{record.revision}
          </p>
          {canWrite &&
            record.status === "confirmed" &&
            record.usable &&
            !retracting && (
              <button
                type="button"
                className="text-button"
                onClick={() => {
                  setPromotionNotice("");
                  setPromoting(record);
                }}
              >
                提升为全局记忆
              </button>
            )}
          {canWrite &&
            record.status === "confirmed" &&
            retracting?.id !== record.id && (
              <button
                className="text-button"
                onClick={() => setRetracting(record)}
              >
                撤回记忆
              </button>
            )}
          {retracting?.id === record.id && (
            <Form
              key={record.id}
              onSubmit={async (data) => {
                await api("personal/memory/retract", {
                  projectId,
                  environment,
                  id: record.id,
                  revision: record.revision,
                  reason: field(data, "reason"),
                });
                setRetracting(undefined);
                onChanged();
                setRevision((value) => value + 1);
              }}
            >
              <FormText label="撤回原因" name="reason" maxLength={2000} />
              <p className="helper">
                撤回后，新调查不再读取该经验；报告历史保留，依赖它的结论会标记失效。
              </p>
              <div className="modal-actions">
                <button
                  className="soft-button"
                  type="button"
                  onClick={() => setRetracting(undefined)}
                >
                  取消
                </button>
                <Submit>确认撤回</Submit>
              </div>
            </Form>
          )}
        </section>
      ))}
      <div className="modal-actions">
        <button className="primary" onClick={onClose}>
          完成
        </button>
      </div>
    </Modal>
  );
}

export function ConfirmMemoryDialog({
  investigationId,
  onClose,
  onSaved,
}: {
  investigationId: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [preview, setPreview] = useState<MemoryPreview>();
  const [error, setError] = useState("");
  const prepare = async () => {
    setError("");
    try {
      setPreview(
        await api<MemoryPreview>("personal/memory/prepare", {
          investigationId,
        }),
      );
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  return (
    <Modal title="存为调查记忆" onClose={onClose}>
      <p className="modal-intro">
        只保存你亲自核实的结果。记忆可供同项目和环境的后续调查查阅。
      </p>
      {!preview ? (
        <>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <Form onSubmit={prepare}>
            <div className="modal-actions">
              <button className="soft-button" type="button" onClick={onClose}>
                取消
              </button>
              <Submit>读取待确认报告</Submit>
            </div>
          </Form>
        </>
      ) : (
        <Form
          onSubmit={async (data) => {
            await api("personal/memory/confirm", {
              investigationId,
              view: preview.view,
              verifiedOutcome: field(data, "verifiedOutcome"),
            });
            onSaved();
            onClose();
          }}
        >
          <div className="open-question">
            <h3>待确认摘要 · 报告修订 {preview.record.reportRevision}</h3>
            <p className="preserve-text">{preview.record.summary}</p>
          </div>
          <FieldArea
            name="verifiedOutcome"
            label="人工核实结果"
            placeholder="写明你核实了什么、用了什么证据，还有哪些项未确认。"
            maxLength={4000}
          />
          <div className="modal-actions">
            <button className="soft-button" type="button" onClick={onClose}>
              取消
            </button>
            <Submit>确认并保存记忆</Submit>
          </div>
        </Form>
      )}
    </Modal>
  );
}
