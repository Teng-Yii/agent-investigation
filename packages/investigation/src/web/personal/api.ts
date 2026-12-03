import type { InvestigationResult, Report } from "../../investigation/types.js";
import type { SourceConfig } from "../../sources/types.js";
import type { User, Project, Incident } from "../team/client.js";

export const projectNotesTitle = "仓库外的背景与排查约定";

export type Identity = {
  user: User;
  csrf: string;
  modelEnabled: boolean;
  modelMode: "manual" | "demo" | "real";
  canSetupModel?: boolean;
  canPickRepositoryDirectory?: boolean;
  localPersonal?: boolean;
};

export interface WorkspaceData {
  projectId: string;
  projects: Project[];
  demoPeriod: string | null;
  modelCatalog?: ModelCatalog;
  installation?: {
    configPath: string;
    budgets: {
      currency: string;
      totalUnits: string;
      runUnits: string;
      maxCalls: number;
    }[];
    routes: {
      id: string;
      credentialEnv: string;
      credentialReady: boolean;
      priceVersion: string;
      priceSource: string;
      baseUrl: string;
      lastVerifiedAt?: string;
    }[];
  };
}

export function projectDisplayName(
  project: Pick<Project, "name"> & { isPersonalDefault?: boolean },
) {
  return project.isPersonalDefault && project.name === "个人工作区"
    ? "个人项目"
    : project.name;
}

export interface ModelCatalog {
  defaultId: string | null;
  routes: {
    id: string;
    label: string;
    provider: string;
    model: string;
    protocol: string;
    currency: string;
    available: boolean;
    reason?: string;
  }[];
  reason?: string;
}

export interface HistoryRow extends Pick<Incident, "id" | "title"> {
  investigation_id: string | null;
  is_draft?: boolean;
  investigation_status: string | null;
  question: string | null;
}

export interface RunDetail extends InvestigationResult {
  routeId?: string;
  routeLabel?: string;
  question?: string;
  budgetIsSynthetic?: boolean;
  notes?: {
    id: string;
    text: string;
    created_at: string;
    scopeRevision: number;
    seq: number;
  }[];
  selectedMaterialIds?: string[];
  history: {
    scope_revision: number;
    run_key: string;
    status: string;
    report: Report;
    sourceAvailable?: boolean;
  }[];
}

export interface BasisRecord {
  id: string;
  revision: number;
  projectId: string;
  environment: string;
  name: string;
  content: string;
  kind: "context" | "procedure";
  enabled: boolean;
}

export interface MemoryRecord {
  id: string;
  revision: number;
  investigationId: string;
  reportRevision: number;
  summary: string;
  outcome: string | null;
  status: string;
  usable: boolean;
  historical: true;
}

export interface MemoryPreview {
  record: MemoryRecord;
  view: unknown;
}

export interface SourceEntry {
  id: string;
  revision: number;
  name: string;
  environment: string;
  kind: SourceConfig["kind"];
  enabled: boolean;
  config?: SourceConfig;
  capabilities: {
    operation: string;
    tools?: string[];
    tables?: { id: string }[];
  };
}

export const scoped = (projectId: string, environment: string) =>
  new URLSearchParams({ projectId, environment }).toString();

export const sourcePath = (project: string, environment?: string) =>
  `projects/${project}/sources${environment ? `?${new URLSearchParams({ environment })}` : ""}`;

export const runPath = (incident: string, run: string) =>
  `incidents/${incident}/investigations/${run}`;

export const modelLabel = (identity: Identity) =>
  !identity.modelEnabled || identity.modelMode === "manual"
    ? "模型未启用"
    : identity.modelMode === "demo"
      ? "模拟模式"
      : "真实模型";

export const statusLabel = (status: string) =>
  ({
    created: "尚未启动",
    queued: "等待执行",
    running: "正在调查",
    completed: "已完成，结论仍需核实",
    partial: "已有部分结果，仍需核实",
    failed: "执行失败",
    waiting_user: "等待补充线索",
    paused_budget: "预算暂停",
    cancelled: "已停止",
    pending: "待领取",
    ready: "等待执行",
    leased: "已领取",
    claimed: "已领取",
    succeeded: "已返回",
    done: "已完成",
    expired: "已超时",
    blocked: "受阻",
    skipped: "未执行",
    stale: "范围已变更",
    invalidated: "已失效",
    waiting: "等待中",
  })[status] ?? status;

export const isRunning = (status?: string) =>
  status === "running" || status === "queued";

export const canResume = (status: string) =>
  ["completed", "partial", "failed", "waiting_user", "paused_budget"].includes(
    status,
  );

export function continuationBlock(
  catalog: ModelCatalog | undefined,
  run: Pick<RunDetail, "routeId" | "budgetIsSynthetic">,
) {
  if (!catalog) return;
  if (!run.routeId)
    return run.budgetIsSynthetic
      ? "这条记录为历史模拟调查。请新建调查以使用已配置的模型。"
      : "这条历史记录没有固定模型。可新建调查继续核查。";
  const route = catalog.routes.find((item) => item.id === run.routeId);
  if (!route?.available)
    return (
      route?.reason || catalog.reason || "原调查模型当前不可用，请联系安装者。"
    );
}

export const localDateTime = (date = new Date()) =>
  new Date(date.valueOf() - date.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);

export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : "请求失败，请重试。";
