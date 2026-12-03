import { createServer, type ServerResponse } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { Pool } from "pg";
import {
  createRunnerFactory,
  type ActiveRuntime,
  type IsolationTarget,
} from "./runner-factory.js";
import { json } from "./http.js";
import { classifyError } from "./errors.js";
import { jsonReader, type Route, type WorkbenchDeps } from "./context.js";
import { systemRoutes } from "./routes/system.js";
import { investigationRoutes } from "./routes/investigations.js";
import { evaluationRoutes } from "./routes/evaluation.js";
import type { Strategy } from "../routing/policy.js";
import type { ModelCapability } from "../routing/model-capabilities.js";
import { publicRuntime, type ProviderRuntime } from "../provider/deepseek.js";
import { demoRuntime } from "../runtime/demo-config.js";
import { inspectSession } from "../runtime/session-recovery.js";
import { MemoryDependencies } from "../memory/dependencies.js";
import { ExperienceStore } from "../memory/experience.js";
import { ObservationCollector } from "../memory/collector.js";
import { MemoryIndexWorker } from "../memory/index-worker.js";
import { StartupRecovery } from "../tasks/startup-recovery.js";
import { TaskBoard } from "../tasks/board.js";
import { MaterialStore, redact } from "../materials/store.js";
import { InvestigationService } from "../investigation/service.js";
import { InputProcessor } from "../events/input-processor.js";
import { SkillRegistry } from "../skills/registry.js";
import { EvaluationApi } from "../evaluation/api.js";

const ROUTES: Route[] = [systemRoutes, investigationRoutes, evaluationRoutes];
const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'";
const ASSETS: Record<string, [file: string, type: string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/app.css": ["app.css", "text/css; charset=utf-8"],
};
const MAX_ERROR_MESSAGE = 400;

/**
 * Single-user loopback workbench. This function wires services together; the
 * HTTP handlers live in ./routes and receive them through WorkbenchDeps.
 */
export async function startWorkbench(
  ctx: Context,
  pool: Pool,
  capabilities: ModelCapability[],
  root: string,
  port: number,
  runtime: ProviderRuntime = demoRuntime,
  isolation: IsolationTarget,
) {
  const host = `127.0.0.1:${port}`,
    origin = `http://${host}`,
    session = randomBytes(32).toString("hex"),
    csrf = randomBytes(32).toString("hex");
  const store = new MaterialStore(pool),
    board = new TaskBoard(pool),
    collector = new ObservationCollector(ctx, pool),
    index = new MemoryIndexWorker(pool);
  const runtimes = new Map<string, ActiveRuntime>();
  const factory = createRunnerFactory(
    ctx,
    pool,
    store,
    capabilities,
    root,
    runtime,
    runtimes,
    isolation,
  );
  const service = new InvestigationService(pool, store, async (input) => {
    const setting = (
      await pool.query<{
        strategy: Strategy;
        scenario: "normal" | "slow" | "unknown";
        context_mode: "native" | "billion";
      }>("SELECT * FROM workbench_settings WHERE investigation_id=$1", [
        input.id,
      ])
    ).rows[0];
    return factory(setting?.strategy ?? "dynamic")({
      ...input,
      demoScenario: setting?.scenario ?? "normal",
      contextMode: setting?.context_mode ?? "native",
    });
  });
  await new StartupRecovery(
    pool,
    (s) => inspectSession(ctx, s),
    runtime.mode === "demo" ? "demo-legacy" : "zh-CN-v1",
  ).recover();
  const dependencies = new MemoryDependencies(pool);
  const invalidateMemory = () =>
    dependencies.invalidateConsumers(async (id) => {
      await runtimes.get(id)?.cancelInvestigation(id);
    });
  const event = async (id: string | null, kind: string) => {
    await pool.query(
      "INSERT INTO workbench_events(investigation_id,kind) VALUES($1,$2)",
      [id, kind],
    );
  };
  const jobs = createJobs(
    async (id, runId) => {
      await service.run(id, runId);
      await collector.drain();
      await index.drain();
      await event(id, "finished");
    },
    (id) => event(id, "run-error"),
  );
  const processor = new InputProcessor(pool, board, async (id, runId) => {
    const oldJob = runId ? jobs.activeFor(id, runId) : undefined;
    if (runId) await runtimes.get(id)?.cancelInvestigation(id, runId);
    await oldJob;
    await invalidateMemory();
  });
  const deps: WorkbenchDeps = {
    ctx,
    pool,
    root,
    runtime,
    store,
    board,
    memory: new ExperienceStore(pool),
    skills: new SkillRegistry(pool),
    index,
    service,
    evaluation: new EvaluationApi(pool, factory, root, runtime),
    processor,
    event,
    run: jobs.run,
    invalidateMemory,
  };

  const server = createServer(async (req, res) => {
    const requestId = randomUUID();
    res.setHeader("x-request-id", requestId);
    try {
      if (
        req.headers.host !== host ||
        (req.headers.origin && req.headers.origin !== origin) ||
        req.headers["sec-fetch-site"] === "cross-site"
      ) {
        json(res, { error: "来源未授权" }, 403);
        return;
      }
      const url = new URL(req.url ?? "/", origin),
        path = url.pathname,
        method = req.method ?? "GET";
      res.setHeader("content-security-policy", CONTENT_SECURITY_POLICY);
      const mode = runtime.mode === "real" ? "real" : "fake";
      if (path === "/health") {
        json(res, { ready: true, mode });
        return;
      }
      if (path === "/api/bootstrap" && method === "GET") {
        res.setHeader(
          "set-cookie",
          `investigation_session=${session}; HttpOnly; SameSite=Strict; Path=/`,
        );
        json(res, {
          csrf,
          mode,
          prices: runtime.prices.version,
          runtime: publicRuntime(runtime),
        });
        return;
      }
      if (path.startsWith("/api/")) {
        const cookies = (req.headers.cookie ?? "").split("; ");
        if (!cookies.includes(`investigation_session=${session}`)) {
          json(res, { error: "会话未初始化" }, 401);
          return;
        }
        if (
          method !== "GET" &&
          (req.headers.origin !== origin ||
            req.headers["x-csrf-token"] !== csrf)
        ) {
          json(res, { error: "写入校验失败" }, 403);
          return;
        }
        const request = { req, res, url, path, method, json: jsonReader(req) };
        for (const route of ROUTES) if (await route(deps, request)) return;
        json(res, { error: "接口不存在" }, 404);
        return;
      }
      await serveAsset(res, root, path, method);
    } catch (error) {
      respondError(res, error, requestId);
    }
  });
  await new Promise<void>((ok, no) => {
    server.once("error", no);
    server.listen(port, "127.0.0.1", ok);
  });
  return {
    server,
    async close() {
      await Promise.all(
        [...runtimes.keys()].map((id) =>
          runtimes.get(id)?.cancelInvestigation(id),
        ),
      );
      await jobs.settled();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/** At most one background run per investigation; a newer run supersedes the record. */
function createJobs(
  work: (id: string, runId: ReturnType<typeof randomUUID>) => Promise<void>,
  onError: (id: string) => Promise<void>,
) {
  const jobs = new Map<string, { runId: string; done: Promise<unknown> }>();
  return {
    run(id: string) {
      if (jobs.has(id)) return;
      const runId = randomUUID();
      const done = work(id, runId)
        .catch(() => onError(id))
        .finally(() => {
          if (jobs.get(id)?.runId === runId) jobs.delete(id);
        });
      jobs.set(id, { runId, done });
    },
    activeFor(id: string, runId: string) {
      const job = jobs.get(id);
      return job?.runId === runId ? job.done : undefined;
    },
    settled: async () => {
      await Promise.all([...jobs.values()].map((j) => j.done));
    },
  };
}

async function serveAsset(
  res: ServerResponse,
  root: string,
  path: string,
  method: string,
) {
  const asset = ASSETS[path];
  if (!asset || method !== "GET" || !Object.hasOwn(ASSETS, path)) {
    json(res, { error: "Not found" }, 404);
    return;
  }
  res.writeHead(200, { "content-type": asset[1], "cache-control": "no-store" });
  res.end(await readFile(resolve(root, "dist/web", asset[0])));
}

function respondError(res: ServerResponse, error: unknown, requestId: string) {
  const { status, internal } = classifyError(error);
  // Never log request bodies, materials, provider messages, or credentials.
  if (internal)
    console.error(
      JSON.stringify({
        event: "workbench.request_failed",
        requestId,
        category: error instanceof Error ? error.name : "unknown",
      }),
    );
  if (res.headersSent) {
    res.end();
    return;
  }
  const message = internal
    ? "请求处理失败，请提供请求编号排查"
    : redact(error instanceof Error ? error.message : "请求失败").slice(
        0,
        MAX_ERROR_MESSAGE,
      );
  json(res, { error: message, requestId }, status);
}
