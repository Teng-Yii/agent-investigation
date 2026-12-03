import { createHash } from "node:crypto";
import { redact } from "../materials/store.js";
import { TeamError, text, uuid } from "./errors.js";

export interface InvestigationRequest {
  requestKey: string;
  question: string;
  materialIds: string[];
  sourceIds?: string[];
  sourceBindings?: { id: string; revision: number }[];
  memoryEnabled?: boolean;
  cooperationEnabled?: boolean;
  /** Set only by the authenticated personal adapter, not the legacy HTTP parser. */
  personalEntry?: boolean;
  budgetUnits: string;
  strategy: string;
  contextMode: string;
  period: string;
  routeId?: string;
}
export function creationHash(request: InvestigationRequest, managed: boolean) {
  const question = redact(text(request.question, "调查问题", 8000));
  const materialIds = [...request.materialIds].sort();
  const sourceIds = [...(request.sourceIds ?? [])].sort();
  // Managed limits and the resolved default are installer state, not part of the caller's intent.
  const input = managed
    ? {
        question,
        materialIds,
        sourceIds,
        sourceBindings: [...(request.sourceBindings ?? [])]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map(({ id, revision }) => ({ id, revision })),
        routeId: request.routeId ?? null,
        strategy: request.strategy,
        contextMode: request.contextMode,
        memoryEnabled: request.memoryEnabled === true,
        cooperationEnabled: request.cooperationEnabled === true,
        personalEntry: request.personalEntry === true,
      }
    : { ...request, question, materialIds, sourceIds };
  const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  return managed ? "managed-v1:" + hash : hash;
}

export interface ContinuationRequest {
  requestKey: string;
  revision: number;
  text: string;
  materialIds: string[];
  timeBudgetMs: number;
}

export function prepareCreationRequest(
  request: InvestigationRequest,
  managed: boolean,
) {
  if (managed && (!request.personalEntry || request.contextMode !== "native"))
    throw new TeamError(
      "INVALID_INPUT",
      "请从个人工作台或 DSH 发起已配置的模型调查。",
    );
  uuid(request.requestKey);
  for (const value of [request.memoryEnabled, request.cooperationEnabled])
    if (value !== undefined && typeof value !== "boolean")
      throw new TeamError("INVALID_INPUT", "记忆与协作选项必须为布尔值");
  const question = redact(text(request.question, "调查问题", 8000));
  const sourceIds = request.sourceIds ?? [];
  if (
    !Array.isArray(sourceIds) ||
    sourceIds.length > 3 ||
    new Set(sourceIds).size !== sourceIds.length
  )
    throw new TeamError("INVALID_INPUT", "每次调查最多选择3个数据源");
  sourceIds.forEach(uuid);
  if (
    request.sourceBindings !== undefined &&
    (!Array.isArray(request.sourceBindings) ||
      request.sourceBindings.length !== sourceIds.length ||
      new Set(request.sourceBindings.map((s) => s?.id)).size !==
        sourceIds.length ||
      request.sourceBindings.some(
        (s) =>
          !s ||
          !sourceIds.includes(s.id) ||
          !Number.isSafeInteger(s.revision) ||
          s.revision < 1,
      ))
  )
    throw new TeamError("INVALID_INPUT", "数据源版本绑定不合法");
  if (
    sourceIds.length &&
    (request.strategy !== "dynamic-single" || request.contextMode !== "native")
  )
    throw new TeamError(
      "INVALID_INPUT",
      "在线采集使用单主Agent/native；已有快照可另作多Agent分析",
    );
  if (
    !Array.isArray(request.materialIds) ||
    (!request.materialIds.length &&
      !sourceIds.length &&
      request.personalEntry !== true) ||
    request.materialIds.length > 20 ||
    new Set(request.materialIds).size !== request.materialIds.length ||
    (!managed && !/^\d{1,15}$/.test(request.budgetUnits)) ||
    ![
      "dynamic-single",
      "dynamic",
      "strong-single",
      "strong-multi",
      "tiered",
    ].includes(request.strategy) ||
    !["native", "billion"].includes(request.contextMode)
  )
    throw new TeamError("INVALID_INPUT", "材料、预算或策略不合法");
  request.materialIds.forEach(uuid);
  return { question, sourceIds, hash: creationHash(request, managed) };
}

export function prepareContinuationRequest(
  run: string,
  request: ContinuationRequest,
) {
  uuid(run);
  uuid(request.requestKey);
  if (
    !Number.isSafeInteger(request.revision) ||
    request.revision < 1 ||
    typeof request.text !== "string" ||
    request.text.length > 8000 ||
    !Array.isArray(request.materialIds) ||
    request.materialIds.length > 20 ||
    new Set(request.materialIds).size !== request.materialIds.length ||
    !Number.isSafeInteger(request.timeBudgetMs) ||
    request.timeBudgetMs < 1000 ||
    request.timeBudgetMs > 300000
  )
    throw new TeamError("INVALID_INPUT", "补充内容、版本或执行时限不合法");
  request.materialIds.forEach(uuid);
  const note = redact(request.text.trim());
  const requestHash = createHash("sha256")
    .update(
      JSON.stringify({
        run,
        revision: request.revision,
        text: note,
        materialIds: [...request.materialIds].sort(),
        timeBudgetMs: request.timeBudgetMs,
      }),
    )
    .digest("hex");
  return { note, requestHash };
}
