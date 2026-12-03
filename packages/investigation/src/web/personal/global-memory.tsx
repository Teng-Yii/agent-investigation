import { useState } from "react";
import { api } from "../team/client.js";
import {
  FieldArea,
  Form,
  FormText,
  Modal,
  Submit,
  field,
  useResource,
} from "./primitives.js";

const path = "personal/global-memory";
type Origin = {
  projectId: string;
  environment: string;
  experienceId: string;
  revision: number;
};
interface GlobalRecord {
  id: string;
  revision: number;
  title: string;
  content: string;
  enabled: boolean;
  state: "active" | "disabled" | "needs_review";
  origin: "manual" | "project";
}
type MethodText = Pick<GlobalRecord, "title" | "content">;

export function GlobalMemoryEditor({
  record,
  source,
  onClose,
  onSaved,
}: {
  record?: GlobalRecord;
  source?: Origin;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [draft, setDraft] = useState<MethodText>({
    title: record?.title ?? "",
    content: record?.content ?? "",
  });
  const [preview, setPreview] = useState(false);
  const [requestKey] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      title={
        source ? "提升为全局记忆" : record ? "编辑全局记忆" : "新增全局记忆"
      }
      onClose={onClose}
      closeDisabled={busy}
    >
      {preview ? (
        <Form
          onSubmit={async () => {
            setBusy(true);
            try {
              await api(path, {
                ...draft,
                ...(!record ? { requestKey } : {}),
                enabled: record?.enabled ?? true,
                ...(record ? { id: record.id, revision: record.revision } : {}),
                ...(source ? { source } : {}),
              });
              onSaved();
            } finally {
              setBusy(false);
            }
          }}
        >
          <h3>跨项目使用预览</h3>
          <p className="helper">
            你在其他项目中发起调查并允许查阅记忆时，Agent
            可以读取以下标题和方法。
          </p>
          <section className="connection">
            <strong>{draft.title}</strong>
            <p className="preserve-text">{draft.content}</p>
          </section>
          {source && (
            <p className="helper">项目的原始报告、日志和附件保留在原项目。</p>
          )}
          <div className="modal-actions">
            <button
              type="button"
              className="soft-button"
              onClick={() => setPreview(false)}
            >
              返回编辑
            </button>
            <Submit>{source ? "确认提升" : "保存全局记忆"}</Submit>
          </div>
        </Form>
      ) : (
        <Form
          onSubmit={async (data) => {
            const title = field(data, "title"),
              content = field(data, "content");
            if (!title || !content) throw Error("请填写标题和通用方法。");
            setDraft({ title, content });
            setPreview(true);
          }}
        >
          <p className="modal-intro">
            {source
              ? "从这条已确认的项目经验中，写下可在其他项目复用的方法。"
              : "写下你想在多个项目中复用的方法。"}{" "}
            请省去内部地址、请求编号和具体案例数据。
          </p>
          <FormText
            name="title"
            label="记忆标题"
            initial={draft.title}
            maxLength={120}
            placeholder="例如：接口超时的第一步检查"
          />
          <FieldArea
            name="content"
            label="通用方法"
            initial={draft.content}
            maxLength={4000}
            placeholder="例如：分别核对排队时间与执行时间，再调查耗时较长的阶段。"
          />
          <div className="modal-actions">
            <button className="soft-button" type="button" onClick={onClose}>
              取消
            </button>
            <Submit>预览跨项目内容</Submit>
          </div>
        </Form>
      )}
    </Modal>
  );
}

export function GlobalMemoryDialog({
  onClose,
  onChanged,
}: {
  onClose: () => void;
  onChanged?: () => void;
}) {
  const [refresh, setRefresh] = useState(0);
  const [editing, setEditing] = useState<GlobalRecord | "new">();
  const [notice, setNotice] = useState("");
  const records = useResource<GlobalRecord[]>(path, refresh);
  function changed(message: string) {
    setEditing(undefined);
    setNotice(message);
    setRefresh((n) => n + 1);
    onChanged?.();
  }
  if (editing)
    return (
      <GlobalMemoryEditor
        record={editing === "new" ? undefined : editing}
        onClose={() => setEditing(undefined)}
        onSaved={() => changed("全局记忆已保存。")}
      />
    );
  return (
    <Modal title="全局记忆" onClose={onClose}>
      <p className="modal-intro">
        这些通用方法可在你参与的多个项目中查阅。项目经验需要明确提升才会出现在这里。
      </p>
      <button
        className="soft-button"
        type="button"
        onClick={() => setEditing("new")}
      >
        新增全局记忆
      </button>
      {notice && (
        <p role="status" className="helper">
          {notice}
        </p>
      )}
      {!records && <p role="status">正在读取全局记忆…</p>}
      {records?.error && (
        <p role="alert" className="form-error">
          {records.error}{" "}
          <button
            type="button"
            className="text-button"
            onClick={() => setRefresh((n) => n + 1)}
          >
            重新读取
          </button>
        </p>
      )}
      {records?.value?.length === 0 && (
        <p className="helper">还没有全局记忆。</p>
      )}
      {records?.value?.map((record) => (
        <section className="connection" key={record.id}>
          <div className="connection-title">
            <strong>{record.title}</strong>
            <span className="small-tag">
              {record.state === "needs_review"
                ? "待复核"
                : record.enabled
                  ? "已启用"
                  : "已停用"}
            </span>
          </div>
          <p className="helper">
            {record.origin === "manual" ? "手动添加" : "由项目经验提升"} · r
            {record.revision}
          </p>
          <p className="preserve-text">{record.content}</p>
          {record.state === "needs_review" ? (
            <p className="helper">
              来源经验已变更或当前不可访问。请先在原项目复核，再提升可复用的方法。
            </p>
          ) : (
            <Form
              onSubmit={async () => {
                await api(path, {
                  id: record.id,
                  revision: record.revision,
                  title: record.title,
                  content: record.content,
                  enabled: !record.enabled,
                });
                changed(
                  record.enabled ? "全局记忆已停用。" : "全局记忆已启用。",
                );
              }}
            >
              <div className="modal-actions">
                <button
                  type="button"
                  className="text-button"
                  aria-label={`编辑：${record.title}`}
                  onClick={() => setEditing(record)}
                >
                  编辑
                </button>
                <button
                  className="soft-button"
                  type="submit"
                  aria-label={`${record.enabled ? "停用" : "启用"}：${record.title}`}
                >
                  {record.enabled ? "停用" : "启用"}
                </button>
              </div>
            </Form>
          )}
        </section>
      ))}
      <div className="modal-actions">
        <button type="button" className="primary" onClick={onClose}>
          完成
        </button>
      </div>
    </Modal>
  );
}
