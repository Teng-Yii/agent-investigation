import type { IncomingMessage, ServerResponse } from "node:http";
import type { Context } from "@deepseek-ai/cordis";
import type { Pool } from "pg";
import type { ProviderRuntime } from "../provider/deepseek.js";
import type { MaterialStore } from "../materials/store.js";
import type { TaskBoard } from "../tasks/board.js";
import type { ExperienceStore } from "../memory/experience.js";
import type { SkillRegistry } from "../skills/registry.js";
import type { MemoryIndexWorker } from "../memory/index-worker.js";
import type { InvestigationService } from "../investigation/service.js";
import type { EvaluationApi } from "../evaluation/api.js";
import type { InputProcessor } from "../events/input-processor.js";
import { body } from "./http.js";
import { WorkbenchError } from "./errors.js";

/** Long-lived services shared by every workbench route. */
export interface WorkbenchDeps {
  ctx: Context;
  pool: Pool;
  root: string;
  runtime: ProviderRuntime;
  store: MaterialStore;
  board: TaskBoard;
  memory: ExperienceStore;
  skills: SkillRegistry;
  index: MemoryIndexWorker;
  service: InvestigationService;
  evaluation: EvaluationApi;
  processor: InputProcessor;
  /** Append a UI refresh event. */
  event(id: string | null, kind: string): Promise<void>;
  /** Start a background investigation run unless one is already active. */
  run(id: string): void;
  /** Cancel runs that consumed experience which has since changed. */
  invalidateMemory(): Promise<unknown>;
}

/** One authenticated API request. */
export interface WorkbenchRequest {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  path: string;
  method: string;
  /** Parse the JSON request body once; rejects non-object payloads. */
  json<T = Record<string, any>>(): Promise<T>;
}

/** Returns true when the route handled the request. */
export type Route = (
  deps: WorkbenchDeps,
  request: WorkbenchRequest,
) => Promise<boolean>;

export function jsonReader(req: IncomingMessage) {
  let parsed: Promise<Record<string, any>> | undefined;
  return <T = Record<string, any>>(): Promise<T> =>
    (parsed ??= (async () => {
      let value: unknown;
      try {
        value = JSON.parse((await body(req)).toString("utf8"));
      } catch {
        throw new WorkbenchError(400, "请求内容不合法或超过大小限制");
      }
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new WorkbenchError(400, "请求内容不合法或超过大小限制");
      return value as Record<string, any>;
    })()) as Promise<T>;
}
