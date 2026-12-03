import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type {
  InvestigationInput,
  Report,
  Scope,
} from "../investigation/types.js";
import type { Strategy } from "../routing/policy.js";
import { InvestigationService } from "../investigation/service.js";
import { MaterialStore } from "../materials/store.js";
import { TaskBoard } from "../tasks/board.js";
import { Outbox } from "../events/outbox.js";
import { InputProcessor } from "../events/input-processor.js";
import { transaction } from "./db.js";
import { incident, activity } from "./incidents.js";
import { access } from "./access.js";
import { remainingCalls } from "../budget/call-capacity.js";
import { BudgetLedger } from "../budget/ledger.js";
import { partialReport } from "../report/render.js";
import { compatibleMaterial, validateReport } from "../report/validate.js";
import { privateHistoryVisibleSql } from "../personal/global-memory-sql.js";
import { invalidMemoryAtRevisionSql } from "../memory/dependencies.js";
import {
  ProvenanceReader,
  type ReadSessionEvents,
} from "../report/provenance.js";
import { TeamError, text, uuid } from "./errors.js";
import {
  installationAccount,
  type InstalledModels,
  type RouteBinding,
} from "../provider/installed.js";
import {
  creationHash,
  prepareCreationRequest,
  prepareContinuationRequest,
  type InvestigationRequest,
  type ContinuationRequest,
} from "./investigation-requests.js";
export type {
  InvestigationRequest,
  ContinuationRequest,
} from "./investigation-requests.js";

export interface TeamRunner {
  run(
    input: InvestigationInput,
    strategy: Strategy,
    binding?: RouteBinding,
  ): Promise<Report>;
  cancel(id: string, runId?: string): Promise<void>;
  parentAccountId?: string;
  readEvents?: ReadSessionEvents;
  modelMode?: "manual" | "demo" | "real";
  installation?: InstalledModels;
}
type ContinuationRecord = {
  created_by: string;
  model_binding: RouteBinding | null;
  model_mode: TeamRunner["modelMode"] | null;
  personal_entry: boolean | null;
  material_ids: string[];
  status: string;
  scope: Scope;
};

export class TeamInvestigations {
  private jobs = new Map<string, Promise<unknown>>();
  private closing = false;
  private service: InvestigationService;
  constructor(
    private pool: Pool,
    private runner?: TeamRunner,
  ) {
    this.service = new InvestigationService(
      pool,
      new MaterialStore(pool),
      async (input) => {
        if (!runner)
          throw new TeamError(
            "UNAVAILABLE",
            "尚未启用模型调查，人工业务仍可使用",
          );
        const binding = (
          await pool.query(
            "SELECT r.created_by,i.project_id,w.strategy,w.context_mode,w.memory_enabled,w.cooperation_enabled,w.model_binding FROM incident_investigations r JOIN incidents i ON i.id=r.incident_id JOIN workbench_settings w ON w.investigation_id=r.investigation_id WHERE r.investigation_id=$1",
            [input.id],
          )
        ).rows[0];
        if (!binding) throw new TeamError("FORBIDDEN", "调查没有业务归属");
        await access(pool, binding.created_by, binding.project_id, true);
        const previous = (await this.history(input.id, input.scope))
          .filter((h) => h.scope_revision < input.scope.revision)
          .at(-1);
        const previousReport =
          previous?.sourceAvailable &&
          ["completed", "partial"].includes(previous.status) &&
          (
            await pool.query(
              `SELECT ${privateHistoryVisibleSql("$1", "$2", "$3")} AS visible`,
              [input.id, previous.scope_revision, input.scope.revision],
            )
          ).rows[0].visible
            ? {
                scopeRevision: previous.scope_revision,
                runId: previous.run_key,
                report: previous.report,
              }
            : undefined;
        return runner.run(
          {
            ...input,
            previousReport,
            contextMode: binding.context_mode,
            memoryEnabled: binding.memory_enabled === true,
            cooperationEnabled: binding.cooperation_enabled === true,
          },
          binding.strategy,
          binding.model_binding ?? undefined,
        );
      },
    );
  }
  get enabled() {
    return !!this.runner && this.runner.modelMode !== "manual";
  }
  get installation() {
    return this.runner?.installation;
  }
  async create(actor: string, id: string, request: InvestigationRequest) {
    return (await this.createRecord(actor, id, request)).id;
  }
  async submit(actor: string, id: string, request: InvestigationRequest) {
    const result = await this.createRecord(actor, id, request);
    if (result.dispatch) await this.start(actor, id, result.id);
    return result.id;
  }
  private async createRecord(
    actor: string,
    id: string,
    request: InvestigationRequest,
  ) {
    if (!this.runner || this.closing)
      throw new TeamError("UNAVAILABLE", "模型调查当前不可用");
    const installation = this.installation;
    const { question, sourceIds, hash } = prepareCreationRequest(
      request,
      Boolean(installation),
    );
    return transaction(this.pool, async (db) => {
      const row = await incident(db, actor, id, true);
      if (row.status === "closed")
        throw new TeamError("INVALID_STATE", "请先重新打开故障");
      const replay = await this.findCreationReplay(
        db,
        id,
        actor,
        request,
        hash,
        installation,
      );
      if (replay) return replay;
      const binding = installation?.pin(request.routeId);
      if (binding && installation) {
        request = {
          ...request,
          routeId: binding.id,
          period: installationAccount(binding.currency),
          budgetUnits: installation.restore(binding).budget.runUnits,
        };
      }
      const sources = (
        await db.query(
          "SELECT id,revision FROM data_sources WHERE id=ANY($1::uuid[]) AND project_id=$2 AND environment=$3 AND enabled FOR SHARE",
          [sourceIds, row.project_id, row.environment],
        )
      ).rows;
      if (sources.length !== sourceIds.length)
        throw new TeamError("FORBIDDEN", "数据源不属于当前项目/环境或未启用");
      if (
        request.sourceBindings?.some(
          (s) => sources.find((r) => r.id === s.id)?.revision !== s.revision,
        )
      )
        throw new TeamError("CONFLICT", "数据源配置已变化，请刷新并重新选择");
      const materials = (
        await db.query(
          "SELECT m.* FROM incident_materials im JOIN materials m ON m.id=im.material_id WHERE im.incident_id=$1 AND im.material_id=ANY($2::uuid[]) AND NOT m.deleted",
          [id, request.materialIds],
        )
      ).rows;
      if (materials.length !== request.materialIds.length)
        throw new TeamError("INVALID_INPUT", "材料必须属于当前故障");
      const parent = await this.creationBudgetAccount(
        db,
        actor,
        request,
        binding,
      );
      const scope = {
        project: row.project_id,
        environment: row.environment,
        version: row.version,
        timeStart: row.occurred_at.toISOString(),
        timeEnd: new Date(
          materials.length
            ? Math.max(...materials.map((m) => Date.parse(m.scope.timeEnd)))
            : Math.max(Date.now(), row.occurred_at.getTime()),
        ).toISOString(),
        revision: 1,
      };
      const inv = await this.service.createInvestigation(
        scope,
        request.materialIds,
        {
          currency: binding?.currency ?? "CNY",
          units: BigInt(request.budgetUnits),
        },
        question,
        { experimentId: parent },
        db,
      );
      if (binding && installation)
        await db.query("UPDATE budget_accounts SET max_calls=$2 WHERE id=$1", [
          inv,
          installation.restore(binding).budget.maxCalls,
        ]);
      await db.query(
        "INSERT INTO workbench_settings(investigation_id,strategy,scenario,context_mode,memory_enabled,cooperation_enabled,personal_entry,model_mode,model_binding) VALUES($1,$2,'normal',$3,$4,$5,$6,$7,$8::jsonb)",
        [
          inv,
          request.strategy,
          request.contextMode,
          request.memoryEnabled === true,
          request.cooperationEnabled === true,
          request.personalEntry === true,
          this.runner?.modelMode ?? null,
          binding ? JSON.stringify(binding) : null,
        ],
      );
      await db.query(
        "INSERT INTO incident_investigations(investigation_id,incident_id,created_by,request_key,request_hash) VALUES($1,$2,$3,$4,$5)",
        [inv, id, actor, request.requestKey, hash],
      );
      if (request.memoryEnabled)
        await db.query(
          "INSERT INTO personal_memory_runs(investigation_id,scope_revision,actor_id) VALUES($1,1,$2)",
          [inv, actor],
        );
      for (const source of sources)
        await db.query(
          "INSERT INTO investigation_sources(investigation_id,source_id,source_revision) VALUES($1,$2,$3)",
          [inv, source.id, source.revision],
        );
      await activity(db, actor, id, "investigation.created", {
        id: inv,
        question,
      });
      return { id: inv, dispatch: true };
    });
  }
  private async findCreationReplay(
    db: PoolClient,
    id: string,
    actor: string,
    request: InvestigationRequest,
    hash: string,
    installation: InstalledModels | undefined,
  ) {
    const existing = (
      await db.query<{
        id: string;
        request_hash: string;
        created_by: string;
        status: string;
        model_binding: RouteBinding | null;
        initial_limit: string;
      }>(
        `SELECT r.investigation_id id,r.request_hash,r.created_by,i.status,w.model_binding,
           COALESCE((SELECT previous_units FROM budget_adjustments WHERE account_id=r.investigation_id ORDER BY created_at,event_id LIMIT 1),b.limit_units) initial_limit
         FROM incident_investigations r JOIN investigations i ON i.id=r.investigation_id
         JOIN budget_accounts b ON b.id=r.investigation_id LEFT JOIN workbench_settings w ON w.investigation_id=r.investigation_id
         WHERE r.incident_id=$1 AND r.request_key=$2`,
        [id, request.requestKey],
      )
    ).rows[0];
    if (!existing) return;
    const stored = existing.model_binding;
    let expected = hash;
    if (stored) {
      if (
        !installation ||
        existing.created_by !== actor ||
        (request.routeId !== undefined && request.routeId !== stored.id)
      )
        throw new TeamError("CONFLICT", "幂等标识已用于不同请求");
      if (!existing.request_hash.startsWith("managed-v1:"))
        expected = creationHash(
          {
            ...request,
            routeId: stored.id,
            period: installationAccount(stored.currency),
            budgetUnits: existing.initial_limit,
          },
          false,
        );
    }
    if (existing.request_hash !== expected)
      throw new TeamError("CONFLICT", "幂等标识已用于不同请求");
    let dispatch = existing.status === "queued" && this.enabled;
    if (dispatch && stored && installation) {
      try {
        installation.restore(stored);
      } catch (error) {
        if (!(error instanceof TeamError)) throw error;
        dispatch = false;
      }
    }
    return { id: existing.id, dispatch };
  }

  private async creationBudgetAccount(
    db: PoolClient,
    actor: string,
    request: InvestigationRequest,
    binding?: RouteBinding,
  ) {
    const parentRow:
      | { account_id: string; synthetic: boolean; created_by?: string }
      | undefined = binding
      ? {
          account_id: installationAccount(binding.currency),
          synthetic: false,
        }
      : (
          await db.query(
            "SELECT account_id,synthetic,created_by FROM team_budget_periods WHERE period=$1",
            [text(request.period, "预算周期", 80)],
          )
        ).rows[0];
    const parent = parentRow?.account_id;
    if (!parent)
      throw new TeamError("INVALID_INPUT", "请先由管理员配置预算周期");
    if (parentRow.synthetic && this.runner?.modelMode !== "demo")
      throw new TeamError(
        "FORBIDDEN",
        "模拟周期不能用于真实或未声明模式的模型调用",
      );
    if (
      request.personalEntry &&
      this.runner?.modelMode === "demo" &&
      (!parentRow.synthetic || parentRow.created_by !== actor)
    )
      throw new TeamError("FORBIDDEN", "个人模拟调查只能使用本人的模拟周期");
    if (this.runner?.parentAccountId && parent !== this.runner.parentAccountId)
      throw new TeamError("FORBIDDEN", "预算周期与本次模型授权不一致");
    return parent;
  }

  private async authorize(
    actor: string,
    id: string,
    run: string,
    write = false,
  ) {
    await incident(this.pool, actor, id, write);
    if (
      !(
        await this.pool.query(
          "SELECT 1 FROM incident_investigations WHERE incident_id=$1 AND investigation_id=$2",
          [id, uuid(run)],
        )
      ).rowCount
    )
      throw new TeamError("NOT_FOUND", "调查不属于此故障");
  }
  async get(actor: string, id: string, run: string) {
    await this.authorize(actor, id, run);
    const result = await this.service.get(run);
    const upperBound = (
      await this.pool.query(
        "SELECT 1 FROM budget_attempts WHERE account_id=$1 AND quote->>'billingBasis'='peak-price-upper-bound' LIMIT 1",
        [run],
      )
    ).rowCount;
    const synthetic =
      (
        await this.pool.query(
          "SELECT p.synthetic FROM budget_accounts b JOIN team_budget_periods p ON p.account_id=b.parent_id WHERE b.id=$1",
          [run],
        )
      ).rows[0]?.synthetic === true;
    const history = result.scope ? await this.history(run, result.scope) : [];
    const [input, notes] = await Promise.all([
      this.pool.query(
        "SELECT i.question,i.material_ids,w.model_binding FROM investigations i LEFT JOIN workbench_settings w ON w.investigation_id=i.id WHERE i.id=$1",
        [run],
      ),
      this.pool.query(
        'SELECT n.event_id AS id,n.text,n.scope_revision AS "scopeRevision",n.seq,o.created_at FROM investigation_notes n JOIN investigation_outbox o ON o.id=n.event_id WHERE n.investigation_id=$1 ORDER BY n.seq',
        [run],
      ),
    ]);
    const provenance =
      this.runner?.readEvents && result.scope
        ? await new ProvenanceReader(this.pool, this.runner.readEvents).read(
            run,
            result.scope.revision,
          )
        : undefined;
    return {
      ...result,
      history,
      question: input.rows[0]?.question,
      ...(input.rows[0]?.model_binding
        ? {
            routeId: input.rows[0].model_binding.id,
            routeLabel: input.rows[0].model_binding.label,
          }
        : {}),
      selectedMaterialIds: input.rows[0]?.material_ids ?? [],
      notes: notes.rows,
      budgetIsSynthetic: synthetic,
      provenance,
      ...(upperBound
        ? { billingBasis: "peak-price-upper-bound" as const }
        : {}),
    };
  }
  private async history(run: string, scope: Scope) {
    const selected = (
      await this.pool.query(
        "SELECT material_ids FROM investigations WHERE id=$1",
        [run],
      )
    ).rows[0]?.material_ids as string[] | undefined;
    const rows = (
      await this.pool.query(
        `SELECT h.scope_revision,h.run_key,h.status,h.report,(h.source_withdrawn OR (${invalidMemoryAtRevisionSql("h.scope_revision")})) AS source_withdrawn FROM investigation_report_history h JOIN investigations i ON i.id=h.investigation_id WHERE h.investigation_id=$1 ORDER BY h.created_at,h.scope_revision`,
        [run],
      )
    ).rows as {
      scope_revision: number;
      run_key: string;
      status: string;
      report: Report;
      source_withdrawn: boolean;
    }[];
    const store = new MaterialStore(this.pool);
    return Promise.all(
      rows.map(async (h) => {
        const sourceAvailable =
          !!selected &&
          !h.source_withdrawn &&
          (
            await validateReport(
              h.report,
              { ...scope, revision: h.scope_revision },
              store,
              selected,
            )
          ).valid;
        return {
          ...h,
          sourceAvailable,
          report: sourceAvailable
            ? h.report
            : partialReport("历史来源已撤回或校验失效，不用于当前结论"),
        };
      }),
    );
  }
  /** Explicit human continuation of a terminal run; preserves account and call history. */
  async resume(
    actor: string,
    id: string,
    run: string,
    request: ContinuationRequest,
  ) {
    if (this.closing || !this.runner)
      throw new TeamError("UNAVAILABLE", "模型调查当前不可用");
    const { note, requestHash } = prepareContinuationRequest(run, request);
    await transaction(this.pool, async (db) => {
      const item = await incident(db, actor, id, true);
      const inv = (
        await db.query<ContinuationRecord>(
          "SELECT i.*,r.created_by,w.personal_entry,w.model_mode,w.model_binding FROM investigations i JOIN incident_investigations r ON r.investigation_id=i.id LEFT JOIN workbench_settings w ON w.investigation_id=i.id WHERE i.id=$1 AND r.incident_id=$2 FOR UPDATE OF i",
          [run, id],
        )
      ).rows[0];
      if (!inv) throw new TeamError("NOT_FOUND", "调查不属于此故障");
      if (
        await this.hasAppliedContinuation(
          db,
          id,
          request.requestKey,
          requestHash,
        )
      )
        return;
      if (
        item.status === "closed" ||
        ![
          "completed",
          "partial",
          "failed",
          "waiting_user",
          "paused_budget",
        ].includes(inv.status) ||
        this.jobs.has(run)
      )
        throw new TeamError(
          "INVALID_STATE",
          "仅已结束或等待补料的调查可继续；取消后的调查不可续查",
        );
      const scopeHasChanged =
        inv.scope.revision !== request.revision ||
        inv.scope.project !== item.project_id ||
        inv.scope.environment !== item.environment ||
        inv.scope.version !== item.version ||
        Date.parse(inv.scope.timeStart) !== item.occurred_at.getTime();
      if (scopeHasChanged)
        throw new TeamError(
          "CONFLICT",
          "调查或事项范围已变化，请刷新；范围更正后需新建调查",
        );
      await access(db, inv.created_by, item.project_id, true);
      await this.assertContinuationBudget(db, run, inv);
      const selected = [
        ...new Set([...inv.material_ids, ...request.materialIds]),
      ];
      if (
        selected.length > 20 ||
        (!note && selected.length === inv.material_ids.length)
      )
        throw new TeamError(
          "INVALID_INPUT",
          "请补充说明或新增材料；每次调查最多20份材料",
        );
      const found = (
        await db.query(
          "SELECT m.* FROM incident_materials im JOIN materials m ON m.id=im.material_id WHERE im.incident_id=$1 AND im.material_id=ANY($2::uuid[]) AND NOT m.deleted",
          [id, selected],
        )
      ).rows;
      if (
        found.length !== selected.length ||
        found.some((m) => !compatibleMaterial(m, inv.scope))
      )
        throw new TeamError(
          "INVALID_INPUT",
          "材料必须属于当前故障并符合调查范围",
        );
      await this.applyContinuationInputs(
        db,
        run,
        request.revision,
        inv.material_ids.length,
        selected,
        note,
      );
      await db.query(
        "UPDATE investigations SET deadline_at=now()+$2*interval '1 millisecond' WHERE id=$1",
        [run, request.timeBudgetMs],
      );
      await db.query(
        `INSERT INTO personal_memory_runs(investigation_id,scope_revision,actor_id)
        SELECT i.id,(i.scope->>'revision')::integer,$2 FROM investigations i
        JOIN workbench_settings w ON w.investigation_id=i.id WHERE i.id=$1 AND w.memory_enabled`,
        [run, actor],
      );
      await activity(db, actor, id, "investigation.continued", {
        id: run,
        requestKey: request.requestKey,
        requestHash,
        previousRevision: request.revision,
        timeBudgetMs: request.timeBudgetMs,
      });
    });
    await this.start(actor, id, run);
  }
  private async applyContinuationInputs(
    db: PoolClient,
    run: string,
    revision: number,
    priorMaterialCount: number,
    selected: string[],
    note: string,
  ) {
    const outbox = new Outbox(this.pool),
      board = new TaskBoard(this.pool);
    const apply = async (
      kind: "materials" | "message",
      payload: Record<string, unknown>,
    ) => {
      const event = await outbox.submit(run, kind, payload, randomUUID(), db);
      await outbox.consume(
        event,
        "input-engine",
        async (client, input) => {
          await board.applyInput(client, input);
        },
        db,
      );
    };
    if (selected.length !== priorMaterialCount)
      await apply("materials", {
        materialIds: selected,
        revision,
      });
    if (note) await apply("message", { text: note });
  }

  private async hasAppliedContinuation(
    db: PoolClient,
    id: string,
    requestKey: string,
    requestHash: string,
  ) {
    const previous = (
      await db.query(
        "SELECT detail FROM incident_activity WHERE incident_id=$1 AND kind='investigation.continued' AND detail->>'requestKey'=$2",
        [id, requestKey],
      )
    ).rows[0];
    if (!previous) return false;
    if (previous.detail.requestHash !== requestHash)
      throw new TeamError("CONFLICT", "幂等标识已用于不同请求");
    return true;
  }

  private async assertContinuationBudget(
    db: PoolClient,
    run: string,
    inv: ContinuationRecord,
  ) {
    if (this.installation) this.installation.restore(inv.model_binding);
    else if (inv.model_binding)
      throw new TeamError("UNAVAILABLE", "请使用原安装配置接续这条调查。");
    const balance = await new BudgetLedger(this.pool).balanceForInvestigation(
      run,
      db,
    );
    if (
      balance.blockedByUnknown ||
      balance.available.units <= 0n ||
      (await remainingCalls(db, run)) <= 0
    )
      throw new TeamError(
        "UNAVAILABLE",
        "预算、调用次数或授权不可用；未知费用须先核对",
      );
    const account = (
      await db.query(
        "SELECT b.parent_id,p.synthetic,p.created_by FROM budget_accounts b LEFT JOIN team_budget_periods p ON p.account_id=b.parent_id WHERE b.id=$1",
        [run],
      )
    ).rows[0];
    if (account.synthetic && this.runner?.modelMode !== "demo")
      throw new TeamError(
        "FORBIDDEN",
        "模拟周期不能用于真实或未声明模式的模型调用",
      );
    if (
      this.runner?.modelMode &&
      inv.model_mode &&
      this.runner.modelMode !== inv.model_mode
    )
      throw new TeamError("FORBIDDEN", "当前运行模式与原调查不同，请新建调查");
    if (
      inv.personal_entry &&
      this.runner?.modelMode === "demo" &&
      (!account.synthetic || account.created_by !== inv.created_by)
    )
      throw new TeamError(
        "FORBIDDEN",
        "个人模拟调查只能使用原创建者的模拟周期",
      );
    if (
      this.runner?.modelMode === "demo" &&
      !inv.model_mode &&
      !account.synthetic
    )
      throw new TeamError(
        "FORBIDDEN",
        "旧调查运行模式未绑定，不能混入模拟结果，请新建调查",
      );
    if (
      this.runner?.parentAccountId &&
      account.parent_id !== this.runner.parentAccountId
    )
      throw new TeamError("FORBIDDEN", "预算周期与本次模型授权不一致");
  }

  async start(actor: string, id: string, run: string) {
    await this.authorize(actor, id, run, true);
    if (this.closing || !this.runner)
      throw new TeamError("UNAVAILABLE", "服务正在停止或模型未启用");
    if (this.jobs.has(run)) return;
    const work = this.service.run(run).finally(() => this.jobs.delete(run));
    this.jobs.set(run, work);
    void work.catch(() => {});
  }
  async cancel(actor: string, id: string, run: string) {
    await this.authorize(actor, id, run, true);
    await transaction(this.pool, async (db) => {
      await incident(db, actor, id, true);
      await new Outbox(this.pool).submit(run, "cancel", {}, randomUUID(), db);
      await activity(db, actor, id, "investigation.cancel_requested", {
        id: run,
      });
    });
    await new InputProcessor(
      this.pool,
      new TaskBoard(this.pool),
      async (key, runId) => {
        await this.runner?.cancel(key, runId ?? undefined);
        await this.jobs.get(key);
      },
    ).drain(run);
  }
  async close() {
    this.closing = true;
    await Promise.all(
      [...this.jobs.keys()].map((id) => this.runner?.cancel(id)),
    );
    await Promise.allSettled([...this.jobs.values()]);
  }
}
