import { json } from "../http.js";
import { WorkbenchError } from "../errors.js";
import type { Route, WorkbenchDeps } from "../context.js";
import { scopeReady } from "../../report/validate.js";
import { renderReport } from "../../report/render.js";
import {
  ProvenanceReader,
  sessionEventReader,
} from "../../report/provenance.js";
import { BudgetLedger } from "../../budget/ledger.js";
import { BudgetReconciliation } from "../../budget/reconciliation.js";
import { Outbox } from "../../events/outbox.js";
import { routingReasons } from "../../routing/reasons.js";
import { confirmedSummary } from "../../memory/knowledge.js";
import {
  ExperienceConflict,
  parseExperienceView,
  reportHash,
} from "../../memory/version.js";

/** Upper bound on files accepted in one create or supplement request. */
export const MAX_FILES_PER_REQUEST = 20;
const STRATEGIES = ["dynamic", "strong-single", "strong-multi", "tiered"];
const SCENARIOS = ["normal", "slow", "unknown"];
const CONTEXT_MODES = ["native", "billion"];
const INVESTIGATION = /^\/api\/investigations\/([a-f0-9-]{36})(?:\/(.*))?$/;

type Files = {
  name: string;
  content: string;
  kind?: "code" | "log" | "document";
}[];

function validFiles(files: unknown): files is Files {
  return Array.isArray(files) && files.length <= MAX_FILES_PER_REQUEST;
}

/** Load a result whose scope is required by provenance and experience views. */
async function scopedResult({ service }: WorkbenchDeps, id: string) {
  const result = await service.get(id);
  if (!result.scope) throw new WorkbenchError(404, "调查范围不存在");
  return { ...result, scope: result.scope };
}

export const investigationRoutes: Route = async (deps, r) => {
  if (r.path === "/api/investigations" && r.method === "POST") {
    await create(deps, await r.json(), r.res);
    return true;
  }
  const match = INVESTIGATION.exec(r.path);
  if (!match) return false;
  const [, id, action = ""] = match;
  const table =
    r.method === "GET" ? reads : r.method === "POST" ? writes : undefined;
  if (!table || !Object.hasOwn(table, action)) return false;
  const handler = table[action];
  await handler(deps, id, r.method === "POST" ? await r.json() : {}, r.res);
  return true;
};

type Handler = (
  deps: WorkbenchDeps,
  id: string,
  data: Record<string, any>,
  res: Parameters<typeof json>[0],
) => Promise<void>;

async function create(
  deps: WorkbenchDeps,
  data: Record<string, any>,
  res: Parameters<typeof json>[0],
) {
  const { runtime, store, service, skills, pool } = deps;
  if (runtime.mode === "real" && data.scenario !== "normal")
    throw new WorkbenchError(
      400,
      "Simulation fault scenarios are unavailable in real mode",
    );
  const contextMode = data.contextMode ?? "native";
  if (
    !scopeReady(data.scope) ||
    !CONTEXT_MODES.includes(contextMode) ||
    !validFiles(data.files) ||
    !/^\d{1,15}$/.test(String(data.budget)) ||
    !SCENARIOS.includes(data.scenario) ||
    !STRATEGIES.includes(data.strategy)
  )
    throw new WorkbenchError(400, "请检查范围、材料、额度与策略");
  const ids: string[] = [];
  for (const f of data.files)
    ids.push((await store.save(f.name, f.content, data.scope, f.kind)).id);
  const id = await service.createInvestigation(
    data.scope,
    ids,
    { currency: "CNY", units: BigInt(data.budget) },
    data.question,
    runtime.mode === "real"
      ? { experimentId: runtime.authorization!.accountId }
      : {},
  );
  if (data.skillId) await skills.pinSkill(id, data.skillId);
  await pool.query(
    "INSERT INTO workbench_settings(investigation_id,strategy,scenario,context_mode) VALUES($1,$2,$3,$4)",
    [id, data.strategy, data.scenario, contextMode],
  );
  await deps.event(id, "created");
  deps.run(id);
  json(res, { id });
}

const reads: Record<string, Handler> = {
  async ""(deps, id, _data, res) {
    const { pool, board, ctx } = deps;
    const [result, inv, budget, tasks, decisions, experience] =
      await Promise.all([
        scopedResult(deps, id),
        pool.query(
          "SELECT i.scope,i.material_ids,i.question,i.deadline_at,b.limit_units,COALESCE(w.context_mode,'native') AS context_mode FROM investigations i JOIN budget_accounts b ON b.id=i.id LEFT JOIN workbench_settings w ON w.investigation_id=i.id WHERE i.id=$1",
          [id],
        ),
        new BudgetLedger(pool).balanceForInvestigation(id),
        board.list(id),
        pool.query(
          "SELECT seq,decision FROM routing_decisions WHERE investigation_id=$1 ORDER BY seq",
          [id],
        ),
        pool.query(
          "SELECT id,status,revision,report_revision,scope,summary,outcome FROM memory_experiences WHERE investigation_id=$1 ORDER BY report_revision DESC",
          [id],
        ),
      ]);
    const revision = result.scope.revision;
    const current = experience.rows.find((e) => e.report_revision === revision);
    json(res, {
      ...result,
      provenance: await new ProvenanceReader(
        pool,
        sessionEventReader(ctx),
      ).read(id, revision),
      ...inv.rows[0],
      budget,
      tasks,
      decisions: decisions.rows.map((row) => ({
        ...row,
        explanation:
          routingReasons[row.decision.reasonCode] ?? row.decision.reasonCode,
      })),
      experiences: experience.rows.map((e) => ({
        ...e,
        summary:
          e.status === "confirmed"
            ? confirmedSummary(e.scope, e.outcome ?? "")
            : e.summary,
      })),
      experienceView: {
        reportHash: reportHash(result.report),
        scopeRevision: revision,
        experienceId: current?.id ?? null,
        experienceRevision: current?.revision ?? null,
      },
    });
  },
  async charges({ pool }, id, _data, res) {
    json(res, {
      attempts: (
        await pool.query(
          "SELECT id,status,maximum_units,actual_units FROM budget_attempts WHERE account_id=$1 ORDER BY created_at",
          [id],
        )
      ).rows,
      reconciliations: await new BudgetReconciliation(pool).list(id),
    });
  },
  async report(deps, id, _data, res) {
    const result = await scopedResult(deps, id);
    result.provenance = await new ProvenanceReader(
      deps.pool,
      sessionEventReader(deps.ctx),
    ).read(id, result.scope.revision);
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end(renderReport(result, deps.runtime.billingBasis));
  },
};

const writes: Record<string, Handler> = {
  async reconcile({ pool, runtime }, id, data, res) {
    if (runtime.mode === "real")
      throw new WorkbenchError(
        400,
        "Real unknown charges stay reserved until provider-backed reconciliation is qualified",
      );
    json(res, await new BudgetReconciliation(pool).propose(id, data as never));
  },
  async "reconcile-apply"(deps, id, data, res) {
    if (deps.runtime.mode === "real")
      throw new WorkbenchError(
        400,
        "Real unknown charges cannot be released by demo reconciliation",
      );
    json(
      res,
      await new BudgetReconciliation(deps.pool).apply(
        id,
        data.id,
        data.confirmed,
      ),
    );
    await deps.event(id, "manual-reconciliation");
  },
  async evidence({ pool, store }, id, data, res) {
    const inv = (
      await pool.query("SELECT material_ids FROM investigations WHERE id=$1", [
        id,
      ])
    ).rows[0];
    if (!inv?.material_ids.includes(data.ref?.materialId))
      throw new WorkbenchError(400, "来源不属于当前调查");
    json(res, { text: await store.readEvidence(data.ref) });
  },
  async materials(deps, id, data, res) {
    const inv = (
      await deps.pool.query("SELECT scope FROM investigations WHERE id=$1", [
        id,
      ])
    ).rows[0];
    if (!inv || !validFiles(data.files) || data.revision !== inv.scope.revision)
      throw new WorkbenchError(400, "范围已变化或材料不合法");
    const ids: string[] = [];
    for (const f of data.files)
      ids.push(
        (await deps.store.save(f.name, f.content, inv.scope, f.kind)).id,
      );
    await new Outbox(deps.pool).submit(id, "materials", {
      materialIds: ids,
      revision: data.revision,
    });
    await submitted(deps, id, "materials", res);
  },
  async input(deps, id, data, res) {
    await new Outbox(deps.pool).submit(id, data.kind, data.payload);
    await submitted(deps, id, "input", res);
  },
  async confirm(deps, id, data, res) {
    const view = parseExperienceView(id, data);
    const draft = await deps.memory.draftExperience(id, view);
    const expected =
      view.experienceId === null
        ? { ...view, experienceId: draft, experienceRevision: 1 }
        : view;
    await deps.memory.confirmExperience(
      draft,
      expected.experienceRevision!,
      { actor: "local-user", verifiedOutcome: data.outcome },
      expected,
    );
    await experienceChanged(deps, id, draft, "memory-confirmed", res);
  },
  async retract(deps, id, data, res) {
    const view = parseExperienceView(id, data);
    if (view.experienceId === null) throw new ExperienceConflict();
    await deps.memory.retractExperience(
      view.experienceId,
      view.experienceRevision!,
      "用户在调查工作台撤回",
      view,
    );
    await experienceChanged(
      deps,
      id,
      view.experienceId,
      "memory-retracted",
      res,
    );
  },
};

/** Apply queued scope input, then restart the investigation on the new revision. */
async function submitted(
  deps: WorkbenchDeps,
  id: string,
  kind: string,
  res: Parameters<typeof json>[0],
) {
  await deps.processor.drain(id);
  await deps.event(id, kind);
  deps.run(id);
  json(res, { ok: true });
}

async function experienceChanged(
  deps: WorkbenchDeps,
  id: string,
  experienceId: string,
  kind: string,
  res: Parameters<typeof json>[0],
) {
  await deps.index.process(experienceId);
  await deps.invalidateMemory();
  await deps.event(id, kind);
  json(res, { ok: true });
}
