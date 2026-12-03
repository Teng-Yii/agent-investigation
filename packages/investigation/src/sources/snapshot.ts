import { TeamError } from "../team/errors.js";
import type { Material } from "../investigation/types.js";
import type {
  CollectionRequest,
  CollectedEvidence,
  SourceConfig,
} from "./types.js";
import { redactSourceValue } from "./redaction.js";

function normalizeBody(
  evidence: CollectedEvidence,
  sourceKind: SourceConfig["kind"],
  maxBytes: number,
) {
  let body = evidence.text,
    truncated = evidence.truncated;
  if (typeof body !== "string")
    throw new TeamError("UNAVAILABLE", "采集结果不是文本");
  let preserveLines = ["repository", "web"].includes(sourceKind);
  if (!preserveLines && /^\s*[[{]/.test(body)) {
    try {
      JSON.parse(body);
      preserveLines = true;
    } catch {
      // Legacy unstructured log/MCP text retains its existing wrapping contract.
    }
  }
  if (preserveLines && body.split("\n").some((line) => line.length > 20000))
    throw new TeamError(
      "UNAVAILABLE",
      "采集正文单行超过 20000 字符，无法保持原行引用；请收窄目标返回字段或使用分行接口。未保存部分快照。",
    );
  if (Buffer.byteLength(body) > maxBytes) {
    if (preserveLines)
      throw new TeamError(
        "UNAVAILABLE",
        "脱敏后正文超过采集上限；请收窄查询范围。",
      );
    body = new TextDecoder().decode(Buffer.from(body).subarray(0, maxBytes), {
      stream: true,
    });
    truncated = true;
  }
  if (!preserveLines)
    body = body
      .split("\n")
      .flatMap((line) => line.match(/[\s\S]{1,2000}/gu) ?? [""])
      .join("\n");
  if (!body.trim())
    body =
      "未返回匹配数据；请核对范围、覆盖与截断标记，不能据此认定事件未发生。";
  return { body, truncated };
}

export function formatEvidenceSnapshot(
  source: { id: string; name: string; config: SourceConfig },
  request: CollectionRequest,
  evidence: CollectedEvidence,
  options: { collectedAt: string; maxBytes: number; secrets: string[] },
) {
  const normalized = normalizeBody(
    evidence,
    source.config.kind,
    options.maxBytes,
  );
  const body = normalized.body;
  let truncated = normalized.truncated;
  const metadata = {
    sourceId: source.id,
    sourceName: source.name,
    sourceKind: source.config.kind,
    collectedAt: options.collectedAt,
    request: redactSourceValue(request, options.secrets),
    truncated,
    details: evidence.metadata,
    scopeBinding: "user-selected; deployment not verified",
  };
  let details = JSON.stringify(metadata);
  if (Buffer.byteLength(details) > 16000) {
    truncated = true;
    details = JSON.stringify({
      ...metadata,
      details: { omitted: true },
      truncated: true,
    });
  }
  if (Buffer.byteLength(details) > 16000) {
    truncated = true;
    details = JSON.stringify({
      ...metadata,
      request: { omitted: true },
      details: { omitted: true },
      truncated: true,
    });
  }
  const content = `采集证据快照\n来源与查询：${details}\n截断：${truncated ? "是；未返回完整内容" : "否（仍须核对采集范围）"}\n以下为采集时的脱敏数据，不证明其它时间或环境状态：\n${body}`;
  return { content, metadataJson: details, truncated };
}

// Saved snapshots have four header lines before the first line of source evidence.
export function snapshotExcerpt(material: Material) {
  const lines = material.content.split("\n");
  const startLine = Math.min(5, lines.length);
  let endLine = startLine;
  let characters = lines[startLine - 1].length;
  while (
    endLine < lines.length &&
    endLine - startLine < 199 &&
    characters + lines[endLine].length + 1 <= 18000
  ) {
    characters += lines[endLine].length + 1;
    endLine++;
  }
  return {
    ref: {
      materialId: material.id,
      revision: material.revision,
      hash: material.hash,
      startLine,
      endLine,
    },
    preview: lines
      .slice(startLine - 1, endLine)
      .join("\n")
      .slice(0, 1000),
    lineCount: lines.length,
  };
}
