import { useEffect, useRef, useState } from "react";
import type { EvidenceRef, Material } from "../../investigation/types.js";
import { api } from "../team/client.js";
import { errorMessage } from "./api.js";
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

export interface PendingMaterial {
  key: string;
  name: string;
  content: string;
  kind: Material["kind"];
  source: string;
}

export type EvidenceOpen =
  | { local: PendingMaterial }
  | { incidentId: string; materialId: string; citation?: EvidenceRef };

const maxBytes = 200_000;
const allowedExtensions =
  /\.(txt|log|md|json|js|ts|tsx|jsx|py|go|sql|diff|patch|yaml|yml|csv)$/i;
const kindOf = (name: string): PendingMaterial["kind"] =>
  /\.log$/i.test(name)
    ? "log"
    : /\.(js|ts|tsx|jsx|py|go|sql|diff|patch)$/i.test(name)
      ? "code"
      : "document";

function checkText(content: string) {
  if (!content.trim()) throw Error("资料内容不能为空。");
  if (new TextEncoder().encode(content).byteLength > maxBytes)
    throw Error("资料超过 200 KB，请先截取相关片段。");
  if (content.includes("\0")) throw Error("仅支持文本、日志或代码。");
}

export function EvidenceDialog({
  onAdd,
  onClose,
}: {
  onAdd: (material: PendingMaterial) => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<"paste" | "file">("paste");
  const [fileError, setFileError] = useState("");
  const [reading, setReading] = useState(false);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  const uploadFile = async (file: File) => {
    setFileError("");
    setReading(true);
    try {
      if (!allowedExtensions.test(file.name) || file.size > maxBytes)
        throw Error("请选择 200 KB 以内的文本、日志或代码文件。");
      const content = await file.text();
      if (!active.current) return;
      checkText(content);
      onAdd({
        key: crypto.randomUUID(),
        name: file.name,
        content,
        kind: kindOf(file.name),
        source: "用户选择的本机文本文件",
      });
      onClose();
    } catch (e) {
      if (active.current) setFileError(errorMessage(e));
    } finally {
      if (active.current) setReading(false);
    }
  };
  return (
    <Modal title="补充资料" onClose={onClose}>
      <p className="modal-intro">
        如有现成的日志、代码片段或文档，可以在这里补充。开始或继续调查时会保存资料，请先脱敏。
      </p>
      <div className="tabs" aria-label="添加方式">
        <button
          className={`tab ${tab === "paste" ? "active" : ""}`}
          aria-pressed={tab === "paste"}
          disabled={reading}
          onClick={() => setTab("paste")}
        >
          粘贴文本
        </button>
        <button
          className={`tab ${tab === "file" ? "active" : ""}`}
          aria-pressed={tab === "file"}
          onClick={() => setTab("file")}
        >
          上传文件
        </button>
      </div>
      {tab === "paste" ? (
        <Form
          onSubmit={async (data) => {
            const content = String(data.get("content") ?? "");
            checkText(content);
            const kind = field(data, "kind") as PendingMaterial["kind"];
            onAdd({
              key: crypto.randomUUID(),
              name: field(data, "name") || "粘贴的资料",
              content,
              kind,
              source: "用户粘贴文本",
            });
            onClose();
          }}
        >
          <FormText
            name="name"
            label="资料名称"
            required={false}
            maxLength={100}
            placeholder="例如：订单接口日志"
          />
          <label className="field">
            资料类型
            <select name="kind" defaultValue="log">
              <option value="log">日志</option>
              <option value="code">代码</option>
              <option value="document">文档 / 查询结果</option>
            </select>
          </label>
          <FieldArea
            name="content"
            label="资料内容"
            placeholder="粘贴要补充的日志、代码片段或查询结果…"
            maxLength={maxBytes}
          />
          <p className="helper">先选与问题相关的片段，后续可以继续补充。</p>
          <div className="modal-actions">
            <button className="soft-button" type="button" onClick={onClose}>
              取消
            </button>
            <Submit>添加到调查</Submit>
          </div>
        </Form>
      ) : (
        <>
          <label className="upload-zone">
            <Icon name="upload" />
            <strong>选择日志、代码或文本文件</strong>
            <span className="helper">
              单个文件不超过 200 KB，不读取未选择的文件。
            </span>
            <input
              type="file"
              accept=".txt,.log,.md,.json,.js,.ts,.tsx,.jsx,.py,.go,.sql,.diff,.patch,.yaml,.yml,.csv"
              disabled={reading}
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = "";
                if (file) void uploadFile(file);
              }}
            />
          </label>
          {fileError && (
            <p className="form-error" role="alert">
              {fileError}
            </p>
          )}
        </>
      )}
    </Modal>
  );
}

export async function saveMaterials(
  incidentId: string,
  pending: PendingMaterial[],
  saved: Map<string, string>,
  startAt: string,
) {
  const timeEnd = new Date(
    Math.max(Date.now(), Date.parse(startAt)),
  ).toISOString();
  const ids: string[] = [];
  for (const { key, ...material } of pending) {
    const cacheKey = `${incidentId}:${key}`;
    const found = saved.get(cacheKey);
    if (found) {
      ids.push(found);
      continue;
    }
    const result = await api<{ id: string; ref: EvidenceRef }>(
      `incidents/${incidentId}/materials`,
      {
        ...material,
        timeEnd,
      },
    );
    saved.set(cacheKey, result.id);
    ids.push(result.id);
  }
  return ids;
}

export function EvidencePanel({
  target,
  onClose,
}: {
  target: EvidenceOpen;
  onClose: () => void;
}) {
  const resource = useResource<Material | null>(
    "local" in target
      ? null
      : `incidents/${target.incidentId}/materials/${target.materialId}`,
  );
  const citation = "citation" in target ? target.citation : undefined;
  const persisted = resource?.value;
  const material = "local" in target ? target.local : persisted;
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const previous =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    close.current?.focus();
    return () => {
      if (previous?.isConnected) previous.focus();
    };
  }, []);
  const invalid =
    citation &&
    persisted &&
    (persisted.deleted ||
      persisted.hash !== citation.hash ||
      persisted.revision !== citation.revision);
  const lines =
    material && !invalid && !persisted?.deleted
      ? material.content.split("\n")
      : [];
  const rangeStarts = citation?.startLine ?? 1;
  const rangeEnds = citation?.endLine ?? 1;
  const start = Math.max(1, rangeStarts - 5);
  const end = Math.min(lines.length, citation ? rangeEnds + 5 : 200);
  return (
    <aside
      className="evidence-panel"
      aria-label="证据详情"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="evidence-header">
        <div className="row-between">
          <h2>证据原文</h2>
          <button
            ref={close}
            className="icon-button"
            aria-label="关闭证据"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </div>
        {material && (
          <div className="evidence-caption">
            <Icon name="file" />
            <span>{material.name}</span>
          </div>
        )}
      </div>
      <div className="evidence-meta">
        <span>只读预览</span>
        {lines.length > 0 && <span>{lines.length} 行</span>}
        {persisted && <span>材料修订 {persisted.revision}</span>}
      </div>
      <div className="evidence-body">
        {resource?.error && (
          <p className="evidence-message form-error" role="alert">
            {resource.error}
          </p>
        )}
        {!("local" in target) && !resource && (
          <p className="evidence-message helper" role="status">
            正在读取材料…
          </p>
        )}
        {(invalid || resource?.value === null || persisted?.deleted) && (
          <p className="evidence-message form-error" role="alert">
            引用的材料已撤回或校验不一致，无法显示引用原文。
          </p>
        )}
        {lines.slice(start - 1, end).map((line, index) => {
          const number = start + index;
          return (
            <div
              key={number}
              className={`code-line ${citation && number >= rangeStarts && number <= rangeEnds ? "highlight" : ""}`}
            >
              <span className="line-number">{number}</span>
              <code>{line}</code>
            </div>
          );
        })}
        {lines.length > end && (
          <p className="evidence-message helper">
            {citation ? "仅显示引用和邻近的行。" : "仅预览前 200 行。"}
          </p>
        )}
      </div>
      <div className="evidence-foot">
        {"local" in target
          ? "尚未保存。开始或继续调查时才会上传材料。"
          : "原文用于核对引用。请自行判断它是否支持调查结论。"}
      </div>
    </aside>
  );
}
