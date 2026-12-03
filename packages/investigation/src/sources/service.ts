import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { transaction } from "../db/transaction.js";
import { access, administrator } from "../team/access.js";
import { incident, activity, changed } from "../team/incidents.js";
import { TeamError, text, uuid } from "../team/errors.js";
import { MaterialStore } from "../materials/store.js";
import { REPOSITORY_CONTEXT_LABEL } from "../materials/basis-label.js";
import { redact } from "../materials/redaction.js";
import { redactSourceValue } from "./redaction.js";
import { formatEvidenceSnapshot, snapshotExcerpt } from "./snapshot.js";
import type { Scope } from "../investigation/types.js";
import {
  parseSourceConfig,
  parseCollectionRequest,
  SOURCE_SECRET,
} from "./config.js";
import {
  SourceError,
  WEB_READ_REQUEST,
  type SourceConfig,
  type CollectionRequest,
  type CollectionContext,
  type SourceAdapter,
  type CollectedEvidence,
  type ConnectionInfo,
} from "./types.js";
export const COLLECTION_LIMITS = {
  timeoutMs: 15000,
  maxBytes: 64000,
  maxRows: 200,
  maxFiles: 32,
  maxScanBytes: 8_000_000,
};
export interface SourceRow {
  id: string;
  project_id: string;
  name: string;
  environment: string;
  config: SourceConfig;
  revision: number;
  enabled: boolean;
}
export interface RunBinding {
  investigationId: string;
  runId: string;
  scopeRevision: number;
  sessionId: string;
}
type CollectionInput = {
  sourceId: string;
  requestKey: string;
  request: unknown;
};
type Queryable = Pick<Pool, "query">;
type AdapterMap = Partial<Record<SourceConfig["kind"], SourceAdapter>>;
/** Include authorization payloads so an echoed token cannot evade exact-value redaction. */
function secretParts(secret: string): string[] {
  const parts = [secret];
  const match = /^(Bearer|Basic)\s+([^\r\n]+)$/i.exec(secret);
  if (match) {
    parts.push(match[2]);
    if (match[1].toLowerCase() === "basic") {
      const decoded = Buffer.from(match[2], "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      if (colon >= 0 && decoded.length > colon + 1)
        parts.push(decoded.slice(colon + 1));
    }
  }
  return [...new Set(parts.filter(Boolean))];
}
export function sourceCapabilities(config: SourceConfig) {
  if (config.kind === "repository")
    return {
      operation: "repository",
      actions: ["list", "search", "read"],
      view: config.ref
        ? "commit"
        : config.location.startsWith("/")
          ? "worktree"
          : "commit",
      ref: config.ref ?? null,
    };
  if (config.kind === "web")
    return {
      operation: "web",
      actions: [WEB_READ_REQUEST.action],
      defaultRequest: WEB_READ_REQUEST,
      pathScope: "configured-origin-and-path",
      javascript: false,
    };
  return config.kind === "ssh-logs"
    ? {
        operation: "logs",
        timeFormat: "ISO8601 with timezone",
        maxWindowDays: 7,
      }
    : config.kind === "ssh-postgres"
      ? {
          operation: "database",
          tables: config.tables.map((t) => ({
            ...t,
            id: `${t.schema}.${t.name}`,
          })),
        }
      : { operation: "mcp", tools: config.allowedTools };
}
async function defaultAdapter(
  kind: SourceConfig["kind"],
): Promise<SourceAdapter> {
  if (kind === "repository")
    return (await import("./repository.js")).repositoryAdapter;
  if (kind === "web") return (await import("./web.js")).webAdapter;
  if (kind === "mcp") return (await import("./mcp.js")).mcpAdapter;
  if (kind === "ssh-logs")
    return (await import("./ssh-logs.js")).sshLogsAdapter;
  return (await import("./ssh-postgres.js")).sshPostgresAdapter;
}
export class SourceService {
  private active = new Map<string, AbortController>();
  close() {
    for (const controller of this.active.values()) controller.abort();
  }
  constructor(
    private pool: Pool,
    private adapters: AdapterMap = {},
    private env: Record<string, string | undefined> = process.env,
  ) {}
  private async admin(db: Queryable, actor: string, project: string) {
    await administrator(db, actor);
    if ((await access(db, actor, project, true)) !== "admin")
      throw new TeamError(
        "FORBIDDEN",
        "配置数据源需要团队管理员及当前项目管理员权限",
      );
  }
  async list(actor: string, project: string, environment?: string) {
    const role = await access(this.pool, actor, project);
    const rows = (
      await this.pool.query<SourceRow>(
        "SELECT * FROM data_sources WHERE project_id=$1 AND ($2::text IS NULL OR environment=$2) ORDER BY created_at,id",
        [project, environment ?? null],
      )
    ).rows;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      environment: r.environment,
      revision: r.revision,
      enabled: r.enabled,
      kind: r.config.kind,
      capabilities: sourceCapabilities(r.config),
      ...(role === "admin" ? { config: r.config } : {}),
    }));
  }
  async save(
    actor: string,
    project: string,
    input: {
      id?: string;
      revision?: number;
      name: string;
      environment: string;
      enabled: boolean;
      config: unknown;
    },
    transactionDb?: PoolClient,
  ) {
    const save = async (db: Queryable) => {
      await this.admin(db, actor, project);
      let config: SourceConfig;
      try {
        config = parseSourceConfig(input.config);
      } catch {
        throw new TeamError(
          "INVALID_INPUT",
          "数据源配置不合法；凭据仅填写本地绑定名称",
        );
      }
      if (typeof input.enabled !== "boolean")
        throw new TeamError("INVALID_INPUT", "启用状态不合法");
      const name = redact(text(input.name, "数据源名称", 120)),
        environment = redact(text(input.environment, "环境", 120));
      if (input.id) {
        const row = (
          await db.query(
            "UPDATE data_sources SET name=$4,environment=$5,enabled=$6,config=$7::jsonb,revision=revision+1 WHERE id=$1 AND project_id=$2 AND revision=$3 RETURNING id,revision",
            [
              uuid(input.id),
              project,
              input.revision,
              name,
              environment,
              input.enabled,
              JSON.stringify(config),
            ],
          )
        ).rows[0];
        if (!row) throw new TeamError("CONFLICT", "数据源已更新，请刷新后核对");
        return row as { id: string; revision: number };
      }
      const id = randomUUID();
      await db.query(
        "INSERT INTO data_sources(id,project_id,name,environment,config,enabled,created_by) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7)",
        [
          id,
          project,
          name,
          environment,
          JSON.stringify(config),
          input.enabled,
          actor,
        ],
      );
      return { id, revision: 1 };
    };
    return transactionDb ? save(transactionDb) : transaction(this.pool, save);
  }
  private async source(
    db: Queryable,
    actor: string,
    project: string,
    id: string,
    environment?: string,
    lock = false,
  ) {
    await access(db, actor, project, true);
    const row = (
      await db.query<SourceRow>(
        "SELECT * FROM data_sources WHERE id=$1 AND project_id=$2" +
          (lock ? " FOR UPDATE" : ""),
        [uuid(id), project],
      )
    ).rows[0];
    if (
      !row ||
      !row.enabled ||
      (environment !== undefined && row.environment !== environment)
    )
      throw new TeamError("FORBIDDEN", "数据源未启用或不属于当前项目/环境");
    row.config = parseSourceConfig(row.config);
    return row;
  }
  private async runBinding(
    db: Queryable,
    source: SourceRow,
    incidentId: string,
    binding: RunBinding,
  ) {
    const row = (
      await db.query(
        "SELECT i.scope,i.status,i.run_id,b.source_revision,r.created_by FROM investigations i JOIN incident_investigations r ON r.investigation_id=i.id JOIN investigation_sources b ON b.investigation_id=i.id AND b.source_id=$2 JOIN investigation_sessions ss ON ss.investigation_id=i.id AND ss.session_id=$4 AND ss.run_id=i.run_id AND ss.scope_revision=(i.scope->>'revision')::int WHERE i.id=$1 AND r.incident_id=$3",
        [binding.investigationId, source.id, incidentId, binding.sessionId],
      )
    ).rows[0];
    if (
      !row ||
      row.status !== "running" ||
      row.run_id !== binding.runId ||
      row.scope.revision !== binding.scopeRevision ||
      row.source_revision !== source.revision
    )
      throw new TeamError("CONFLICT", "调查或数据源授权版本已变化");
    await access(db, row.created_by, source.project_id, true);
    return row;
  }
  private secretValues(config: SourceConfig): string[] {
    const bindings =
      config.kind === "mcp" || config.kind === "web"
        ? [config.bearerBinding]
        : config.kind === "repository"
          ? [config.authorizationBinding]
          : config.kind === "ssh-postgres"
            ? [config.passwordBinding]
            : [];
    return bindings.flatMap((name) =>
      name && SOURCE_SECRET.test(name) && this.env[name]
        ? secretParts(this.env[name]!)
        : [],
    );
  }
  private async execute<T>(
    source: SourceRow,
    actor: string,
    collectionId: string,
    operation: (adapter: SourceAdapter, ctx: CollectionContext) => Promise<T>,
    signal?: AbortSignal,
    binding?: RunBinding,
    incidentId?: string,
  ): Promise<T> {
    const controller = new AbortController(),
      secrets: string[] = this.secretValues(source.config);
    this.active.set(collectionId, controller);
    const timer = setTimeout(
      () => controller.abort(),
      COLLECTION_LIMITS.timeoutMs,
    );
    timer.unref();
    let polling = false;
    const poll = setInterval(() => {
      if (polling) return;
      polling = true;
      void (async () => {
        const current = await this.source(
          this.pool,
          actor,
          source.project_id,
          source.id,
          source.environment,
        );
        if (current.revision !== source.revision) throw Error("changed");
        const row = (
          await this.pool.query(
            "SELECT status FROM source_collections WHERE id=$1",
            [collectionId],
          )
        ).rows[0];
        if (row?.status !== "pending") throw Error("cancelled");
        if (binding && incidentId)
          await this.runBinding(this.pool, current, incidentId, binding);
      })()
        .catch(() => controller.abort())
        .finally(() => {
          polling = false;
        });
    }, 250);
    poll.unref();
    const combined = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    try {
      if (combined.aborted) throw new SourceError("CANCELLED", "采集已取消");
      const ctx: CollectionContext = {
        signal: combined,
        limits: COLLECTION_LIMITS,
        resolveSecret: (name) => {
          if (
            !SOURCE_SECRET.test(name) ||
            !this.env[name] ||
            this.env[name]!.length > 8192
          )
            throw new SourceError("UNAVAILABLE", "凭据绑定未配置");
          const secret = this.env[name]!;
          secrets.push(...secretParts(secret));
          return secret;
        },
      };
      const result = await operation(
        this.adapters[source.config.kind] ??
          (await defaultAdapter(source.config.kind)),
        ctx,
      );
      if (combined.aborted)
        throw new SourceError("CANCELLED", "采集已取消或超过时限");
      return redactSourceValue(result, secrets) as T;
    } catch (error) {
      const code = combined.aborted
        ? "CANCELLED"
        : error instanceof SourceError
          ? error.code
          : "UNAVAILABLE";
      await this.pool.query(
        "UPDATE source_collections SET status=$2,error_code=$3,finished_at=now() WHERE id=$1 AND status='pending'",
        [collectionId, code === "CANCELLED" ? "cancelled" : "failed", code],
      );
      throw new TeamError(
        code === "FORBIDDEN"
          ? "FORBIDDEN"
          : code === "INVALID_INPUT"
            ? "INVALID_INPUT"
            : "UNAVAILABLE",
        code === "CANCELLED"
          ? "采集已取消、授权变化或超过时限"
          : error instanceof SourceError && error.hint === "authentication"
            ? "目标需要登录或当前认证无权读取；请配置专用认证绑定或使用已授权的 API/MCP，网页读取不会复用浏览器登录态"
            : error instanceof SourceError && error.hint === "redirect"
              ? "目标返回了跳转；请提供允许读取的最终地址，系统不会自动跟随跳转"
              : error instanceof SourceError && error.hint === "content"
                ? "目标没有可读取的静态文本；需要执行脚本或交互的平台请使用已授权的 API/MCP"
                : "采集未完成，请检查连接、凭据绑定、白名单与只读权限",
      );
    } finally {
      clearTimeout(timer);
      clearInterval(poll);
      this.active.delete(collectionId);
    }
  }
  async check(
    actor: string,
    project: string,
    sourceId: string,
    requestKey: string,
    signal?: AbortSignal,
  ) {
    await access(this.pool, actor, project, true);
    uuid(requestKey);
    const { source, id, previous } = await transaction(
      this.pool,
      async (db) => {
        const source = await this.source(
          db,
          actor,
          project,
          sourceId,
          undefined,
          true,
        );
        const old = (
          await db.query(
            "SELECT * FROM source_collections WHERE source_id=$1 AND request_key=$2",
            [source.id, requestKey],
          )
        ).rows[0];
        if (old) {
          if (
            old.actor_id !== actor ||
            old.operation !== "check" ||
            old.source_revision !== source.revision
          )
            throw new TeamError("CONFLICT", "请求标识冲突");
          return { source, id: old.id, previous: old };
        }
        const count = Number(
          (
            await db.query(
              "SELECT count(*) AS n FROM source_collections WHERE source_id=$1 AND operation='check' AND started_at>now()-interval '1 hour'",
              [source.id],
            )
          ).rows[0].n,
        );
        if (count >= 12)
          throw new TeamError("RATE_LIMITED", "此数据源本小时连接检查已达上限");
        const id = randomUUID();
        await db.query(
          "INSERT INTO source_collections(id,source_id,source_revision,request_key,request_hash,actor_id,operation,status,request) VALUES($1,$2,$3,$4,'check',$5,'check','pending','{}')",
          [id, source.id, source.revision, requestKey, actor],
        );
        return { source, id, previous: null };
      },
    );
    if (previous) {
      if (previous.status !== "completed")
        throw new TeamError("CONFLICT", "该检查已执行或正在执行，请查看状态");
      return previous.metadata as ConnectionInfo;
    }
    try {
      const info = await this.execute(
        source,
        actor,
        id,
        async (a, ctx) => {
          const info = await a.check(source.config, ctx);
          if (Buffer.byteLength(JSON.stringify(info)) > ctx.limits.maxBytes)
            throw new SourceError("LIMIT", "Connection result exceeds limit");
          return info;
        },
        signal,
      );
      if (Buffer.byteLength(JSON.stringify(info)) > COLLECTION_LIMITS.maxBytes)
        throw new TeamError("UNAVAILABLE", "脱敏后的连接检查结果超过返回上限");
      await transaction(this.pool, async (db) => {
        const current = await this.source(
          db,
          actor,
          project,
          sourceId,
          undefined,
          true,
        );
        if (current.revision !== source.revision)
          throw new TeamError("CONFLICT", "数据源配置已更新");
        await db.query(
          "UPDATE source_collections SET status='completed',metadata=$2::jsonb,finished_at=now() WHERE id=$1 AND status='pending'",
          [id, JSON.stringify(info)],
        );
      });
      return info;
    } catch (error) {
      await this.pool.query(
        "UPDATE source_collections SET status='failed',error_code='CHECK_FAILED',finished_at=now() WHERE id=$1 AND status='pending'",
        [id],
      );
      throw error;
    }
  }
  async collect(
    actor: string,
    incidentId: string,
    input: CollectionInput,
    signal?: AbortSignal,
    binding?: RunBinding,
  ) {
    const prepared = await this.reserveCollection(
      actor,
      incidentId,
      input,
      binding,
    );
    const { source, request, id } = prepared;
    if (prepared.previous) {
      if (prepared.previous.status !== "completed")
        throw new TeamError("CONFLICT", "该采集已执行或正在执行，请查看记录");
      return this.collectionResult(id, prepared.previous.material_id);
    }
    try {
      const evidence = await this.execute<CollectedEvidence>(
        source,
        actor,
        id,
        (a, ctx) => a.collect(source.config, request, ctx),
        signal,
        binding,
        incidentId,
      );
      const snapshot = formatEvidenceSnapshot(source, request, evidence, {
        collectedAt: new Date().toISOString(),
        maxBytes: COLLECTION_LIMITS.maxBytes,
        secrets: this.secretValues(source.config),
      });
      const repositoryCode =
        source.config.kind === "repository" &&
        request.kind === "repository" &&
        request.action === "read" &&
        evidence.materialKind === "code";
      const repositoryContext =
        source.config.kind === "repository" && !repositoryCode;
      const materialId = await transaction(this.pool, async (db) => {
        const item = await incident(db, actor, incidentId, true),
          current = await this.source(
            db,
            actor,
            item.project_id,
            source.id,
            item.environment,
            true,
          );
        if (
          item.status === "closed" ||
          current.revision !== source.revision ||
          item.environment !== prepared.item.environment ||
          item.version !== prepared.item.version ||
          item.occurred_at.getTime() !== prepared.item.occurred_at.getTime()
        )
          throw new TeamError("CONFLICT", "采集期间数据源或事项范围已变化");
        const active = (
          await db.query(
            "SELECT status FROM source_collections WHERE id=$1 FOR UPDATE",
            [id],
          )
        ).rows[0];
        if (active?.status !== "pending" || signal?.aborted)
          throw new TeamError("CONFLICT", "采集已取消");
        const run = binding
          ? await this.runBinding(db, current, incidentId, binding)
          : undefined;
        const scope: Scope = run?.scope ?? {
          project: item.project_id,
          environment: item.environment,
          version: item.version,
          timeStart:
            request.kind === "logs"
              ? request.timeStart
              : item.occurred_at.toISOString(),
          timeEnd:
            request.kind === "logs"
              ? request.timeEnd
              : new Date(
                  Math.max(Date.now(), item.occurred_at.getTime()),
                ).toISOString(),
          revision: 1,
        };
        const saved = await new MaterialStore(db).save(
          `${repositoryContext ? REPOSITORY_CONTEXT_LABEL + " · " : ""}collection-${id}.txt`,
          snapshot.content,
          scope,
          repositoryCode
            ? "code"
            : source.config.kind === "ssh-logs"
              ? "log"
              : "document",
        );
        await db.query(
          "INSERT INTO incident_materials(incident_id,material_id,uploaded_by,source) VALUES($1,$2,$3,$4)",
          [incidentId, saved.id, actor, `采集：${source.name}`],
        );
        if (binding) {
          const locked = (
            await db.query(
              "SELECT material_ids FROM investigations WHERE id=$1 AND run_id=$2 AND status='running' AND (scope->>'revision')::int=$3 FOR UPDATE",
              [binding.investigationId, binding.runId, binding.scopeRevision],
            )
          ).rows[0];
          if (!locked || locked.material_ids.length >= 20)
            throw new TeamError("CONFLICT", "调查已变化或材料数量达到上限");
          await db.query(
            "UPDATE investigations SET material_ids=array_append(material_ids,$2::uuid) WHERE id=$1",
            [binding.investigationId, saved.id],
          );
          const bound = await db.query(
            "UPDATE investigation_sessions SET material_ids=array_append(material_ids,$2::uuid) WHERE session_id=$1 AND investigation_id=$3 AND run_id=$4 AND scope_revision=$5 RETURNING session_id",
            [
              binding.sessionId,
              saved.id,
              binding.investigationId,
              binding.runId,
              binding.scopeRevision,
            ],
          );
          if (!bound.rowCount)
            throw new TeamError("CONFLICT", "会话归属已变化");
        }
        await db.query(
          "UPDATE source_collections SET status='completed',material_id=$2,metadata=$3::jsonb,finished_at=now() WHERE id=$1",
          [id, saved.id, snapshot.metadataJson],
        );
        await activity(db, actor, incidentId, "source.collected", {
          sourceId: source.id,
          collectionId: id,
          materialId: saved.id,
          truncated: snapshot.truncated,
        });
        await changed(db, incidentId);
        return saved.id;
      });
      return this.collectionResult(id, materialId);
    } catch (error) {
      await this.pool.query(
        "UPDATE source_collections SET status='failed',error_code='COLLECTION_FAILED',finished_at=now() WHERE id=$1 AND status='pending'",
        [id],
      );
      if (error instanceof TeamError) throw error;
      throw new TeamError("UNAVAILABLE", "采集未完成，未发布证据快照");
    }
  }
  private reserveCollection(
    actor: string,
    incidentId: string,
    input: CollectionInput,
    binding?: RunBinding,
  ) {
    uuid(input.requestKey);
    return transaction(this.pool, async (db) => {
      const item = await incident(db, actor, incidentId, true);
      if (item.status === "closed")
        throw new TeamError("INVALID_STATE", "请先重新打开事项");
      const source = await this.source(
        db,
        actor,
        item.project_id,
        input.sourceId,
        item.environment,
        true,
      );
      let request: CollectionRequest;
      try {
        request = parseCollectionRequest(source.config, input.request);
      } catch {
        throw new TeamError(
          "INVALID_INPUT",
          source.config.kind === "web"
            ? `网页读取参数无效。读取配置地址用 request=${JSON.stringify(WEB_READ_REQUEST)}，也可省略 action。仅可另加配置范围内的 path；不接受完整 URL、搜索或行号。`
            : "采集参数不符合数据源白名单或限制",
        );
      }
      const run = binding
        ? await this.runBinding(db, source, incidentId, binding)
        : undefined;
      if (
        run &&
        request.kind === "logs" &&
        (Date.parse(request.timeStart) < Date.parse(run.scope.timeStart) ||
          Date.parse(request.timeEnd) > Date.parse(run.scope.timeEnd))
      )
        throw new TeamError("INVALID_INPUT", "采集时间必须在本轮调查范围内");
      const fingerprint = createHash("sha256")
        .update(
          JSON.stringify({
            actor,
            incidentId,
            revision: source.revision,
            request,
            binding,
          }),
        )
        .digest("hex");
      await db.query(
        "UPDATE source_collections SET status='failed',error_code='INTERRUPTED',finished_at=now() WHERE source_id=$1 AND status='pending' AND started_at<now()-interval '30 seconds'",
        [source.id],
      );
      const old = (
        await db.query(
          "SELECT * FROM source_collections WHERE source_id=$1 AND request_key=$2",
          [source.id, input.requestKey],
        )
      ).rows[0];
      if (old) {
        if (old.request_hash !== fingerprint)
          throw new TeamError("CONFLICT", "幂等标识已用于不同请求");
        return { source, request, item, id: old.id, previous: old };
      }
      const count = Number(
        (
          await db.query(
            "SELECT count(*) AS n FROM source_collections WHERE operation='collect' AND (CASE WHEN $2::text IS NULL THEN incident_id=$1 ELSE investigation_id=$2 AND run_id=$3::uuid END)",
            [
              incidentId,
              binding?.investigationId ?? null,
              binding?.runId ?? null,
            ],
          )
        ).rows[0].n,
      );
      if (count >= (binding ? 8 : 20))
        throw new TeamError(
          "RATE_LIMITED",
          binding
            ? "本轮调查采集次数已达8次上限"
            : "本事项手动采集已达20次上限",
        );
      if (
        (
          await db.query(
            "SELECT 1 FROM source_collections WHERE source_id=$1 AND status='pending'",
            [source.id],
          )
        ).rowCount
      )
        throw new TeamError("CONFLICT", "此数据源正在采集，请等待完成或取消");
      const id = randomUUID();
      await db.query(
        "INSERT INTO source_collections(id,source_id,source_revision,request_key,request_hash,incident_id,investigation_id,run_id,scope_revision,actor_id,operation,status,request) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'collect','pending',$11::jsonb)",
        [
          id,
          source.id,
          source.revision,
          input.requestKey,
          fingerprint,
          incidentId,
          binding?.investigationId ?? null,
          binding?.runId ?? null,
          binding?.scopeRevision ?? null,
          actor,
          JSON.stringify(
            redactSourceValue(request, this.secretValues(source.config)),
          ),
        ],
      );
      return { source, request, item, id, previous: null };
    });
  }

  private async collectionResult(id: string, materialId: string) {
    const m = await new MaterialStore(this.pool).get(materialId);
    const metadata = (
      await this.pool.query(
        "SELECT metadata FROM source_collections WHERE id=$1",
        [id],
      )
    ).rows[0]?.metadata;
    return {
      collectionId: id,
      materialId: m.id,
      name: m.name,
      kind: m.kind,
      ...snapshotExcerpt(m),
      metadata,
    };
  }
  async collections(actor: string, incidentId: string) {
    await incident(this.pool, actor, incidentId);
    return (
      await this.pool.query(
        "SELECT c.id,c.source_id,s.name AS source_name,c.operation,c.status,c.material_id,c.error_code,c.metadata,c.started_at,c.finished_at FROM source_collections c JOIN data_sources s ON s.id=c.source_id WHERE c.incident_id=$1 ORDER BY c.started_at DESC LIMIT 100",
        [incidentId],
      )
    ).rows;
  }
  async cancel(actor: string, incidentId: string, id: string) {
    await transaction(this.pool, async (db) => {
      await incident(db, actor, incidentId, true);
      const out = await db.query(
        "UPDATE source_collections SET status='cancelled',error_code='CANCELLED',finished_at=now() WHERE id=$1 AND incident_id=$2 AND status='pending' RETURNING id",
        [uuid(id), incidentId],
      );
      if (!out.rowCount)
        throw new TeamError("CONFLICT", "采集已结束或不属于此事项");
    });
  }
  async boundSources(actor: string, incidentId: string, binding: RunBinding) {
    const item = await incident(this.pool, actor, incidentId, true);
    const rows = (
      await this.pool.query<SourceRow>(
        "SELECT s.* FROM data_sources s JOIN investigation_sources b ON b.source_id=s.id WHERE b.investigation_id=$1 ORDER BY s.id",
        [binding.investigationId],
      )
    ).rows;
    for (const source of rows) {
      await this.source(
        this.pool,
        actor,
        item.project_id,
        source.id,
        item.environment,
      );
      await this.runBinding(this.pool, source, incidentId, binding);
    }
    return rows.map((s) => ({
      id: s.id,
      name: s.name,
      kind: s.config.kind,
      capabilities: sourceCapabilities(s.config),
    }));
  }
}
