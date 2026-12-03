import { transaction } from "../db/transaction.js";
import { reportOutputLimit } from "../runtime/report-output.js";
import {
  captureImplementation,
  type ImplementationManifest,
} from "./implementation-manifest.js";
import type { ProviderRuntime } from "../provider/deepseek.js";
import { demoRuntime } from "../runtime/demo-config.js";
import { ExperienceStore } from "../memory/experience.js";
import { MemoryIndexWorker } from "../memory/index-worker.js";
import {
  loadCatalog,
  arms,
  rubricKeys,
  digest,
  type EvaluationCase,
} from "./catalog.js";
import { randomUUID } from "node:crypto";
import { redact } from "../materials/store.js";
import type { Pool } from "pg";
import { InvestigationService } from "../investigation/service.js";
import { MaterialStore } from "../materials/store.js";
import type { InvestigationRunner } from "../investigation/types.js";
import type { Money } from "../budget/types.js";
import type { Strategy } from "../routing/policy.js";
export interface EvaluationRequest {
  caseId: string;
  arm: keyof typeof arms;
  repeat: number;
  experimentId: string;
  configHash: string;
}
export class EvaluationApi {
  private implementation: Promise<ImplementationManifest>;
  private active = new Map<string, Promise<unknown>>();
  constructor(
    private readonly pool: Pool,
    private readonly runner: (strategy: Strategy) => InvestigationRunner,
    private readonly projectRoot = process.cwd(),
    private readonly runtime: ProviderRuntime = demoRuntime,
  ) {
    this.implementation = captureImplementation(projectRoot);
    void this.implementation.catch(() => {});
  }
  async createExperiment(
    id: string,
    total: Money,
    perRun: bigint,
    configHash: string,
    mode: "test" | "real",
  ): Promise<{ configHash: string }> {
    if (mode !== (this.runtime.mode === "real" ? "real" : "test"))
      throw Error("Real evaluation requires authorized real runtime");
    if (
      mode === "real" &&
      (id !== this.runtime.authorization?.accountId ||
        total.units !== BigInt(this.runtime.authorization.totalUnits) ||
        Date.parse(this.runtime.authorization.expiresAt) <= Date.now())
    )
      throw Error("Real evaluation must use the authorized shared parent");
    if (
      !id ||
      !configHash ||
      total.units <= 0n ||
      perRun <= 0n ||
      perRun > total.units
    )
      throw Error("Invalid experiment limits");
    const catalog = await this.frozenCatalog();
    if (configHash !== "auto" && configHash !== catalog.configHash)
      throw Error("Frozen configuration mismatch");
    configHash = catalog.configHash;
    return transaction(this.pool, async (db) => {
      if (mode === "test")
        await db.query(
          "INSERT INTO budget_accounts(id,currency,unit_scale,limit_units) VALUES($1,$2,6,$3)",
          [id, total.currency, total.units.toString()],
        );
      await db.query(
        "INSERT INTO evaluation_experiments(id,per_run_units,config_hash,mode,snapshot) VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT(id) DO NOTHING",
        [id, perRun.toString(), configHash, mode, JSON.stringify(catalog)],
      );
      const stored = (
        await db.query(
          "SELECT config_hash,per_run_units FROM evaluation_experiments WHERE id=$1",
          [id],
        )
      ).rows[0];
      if (
        stored.config_hash !== configHash ||
        BigInt(stored.per_run_units) !== perRun
      )
        throw Error("Experiment already frozen with different configuration");
      return { configHash };
    });
  }
  async startEvaluationCase(
    request: EvaluationRequest,
  ): Promise<{ runId: string }> {
    if (
      !request.caseId ||
      !Object.hasOwn(arms, request.arm) ||
      !Number.isSafeInteger(request.repeat) ||
      request.repeat < 0 ||
      request.repeat > 2
    )
      throw Error("Unregistered evaluation case/arm/repeat");
    const db = await this.pool.connect();
    let runId: string;
    let created = false;
    try {
      await db.query("BEGIN");
      const exp = (
        await db.query(
          "SELECT e.*,b.currency FROM evaluation_experiments e JOIN budget_accounts b ON b.id=e.id WHERE e.id=$1 FOR UPDATE OF e",
          [request.experimentId],
        )
      ).rows[0];
      if (
        !exp ||
        exp.mode !== (this.runtime.mode === "real" ? "real" : "test") ||
        exp.config_hash !== request.configHash
      )
        throw Error("Evaluation configuration mismatch");
      const existing = (
        await db.query(
          "SELECT run_id FROM evaluation_runs WHERE experiment_id=$1 AND case_id=$2 AND arm=$3 AND repeat=$4",
          [request.experimentId, request.caseId, request.arm, request.repeat],
        )
      ).rows[0];
      if (existing) {
        await db.query("COMMIT");
        return { runId: existing.run_id };
      }
      const currentImplementation = await captureImplementation(
        this.projectRoot,
      );
      if (
        currentImplementation.contentHash !==
        (await this.implementation).contentHash
      )
        throw Error(
          "Evaluation implementation changed after startup; restart before creating a new run",
        );
      const definition: EvaluationCase | undefined = exp.snapshot?.cases.find(
        (c: EvaluationCase) => c.id === request.caseId,
      );
      const arm = exp.snapshot?.arms[request.arm];
      if (!definition || !arm)
        throw Error("Case or arm absent from frozen experiment");
      if (definition.split !== "dev" && !definition.truth_reviewed)
        throw Error("Reviewed truth required outside dev");
      const store = new MaterialStore(this.pool),
        scope = { ...definition.scope, project: "eval:" + randomUUID() },
        ids = [];
      for (const m of definition.materials)
        ids.push((await store.save(m.name, m.content, scope, m.kind)).id);
      if (arm.memoryEnabled)
        for (const seed of definition.memorySeeds ?? []) {
          const seedScope = {
            ...scope,
            version: seed.version,
            timeStart: "2026-11-10T00:00:00Z",
            timeEnd: "2026-11-10T01:00:00Z",
          };
          const m = await store.save(seed.name, seed.content, seedScope);
          const sourceService = new InvestigationService(
            this.pool,
            store,
            async () => ({
              facts: [{ text: seed.summary, evidence: [m.ref] }],
              hypotheses: [],
              conflicts: [],
              missing: [],
              nextChecks: [],
            }),
          );
          const sourceId = await sourceService.createInvestigation(
            seedScope,
            [m.id],
            { currency: exp.currency, units: 1n },
            "Synthetic historical seed; no model execution",
            { experimentId: request.experimentId },
          );
          await sourceService.run(sourceId);
          const memory = new ExperienceStore(this.pool),
            eid = await memory.draftExperience(sourceId);
          await memory.confirmExperience(eid, 1, {
            actor: "synthetic-evaluation-seed",
            verifiedOutcome: seed.outcome,
          });
          await new MemoryIndexWorker(this.pool).process(eid);
        }
      const service = new InvestigationService(this.pool, store, (input) =>
        this.runner(arm.strategy)({
          ...input,
          contextMode: arm.contextMode,
          memoryEnabled: arm.memoryEnabled,
          reviewEnabled: arm.reviewEnabled !== false,
        }),
      );
      runId = await service.createInvestigation(
        scope,
        ids,
        { currency: exp.currency, units: BigInt(exp.per_run_units) },
        definition.question,
        { experimentId: request.experimentId },
      );
      await db.query(
        "INSERT INTO evaluation_runs(run_id,experiment_id,case_id,arm,repeat,config_hash,source_family,split,case_snapshot,arm_snapshot,execution_manifest) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb)",
        [
          runId,
          request.experimentId,
          request.caseId,
          request.arm,
          request.repeat,
          request.configHash,
          definition.source_family,
          definition.split,
          JSON.stringify(definition),
          JSON.stringify(arm),
          JSON.stringify({
            version: 1,
            reportOutputTokens: reportOutputLimit(this.runtime),
            implementation: await this.implementation,
            experimentImplementationHash:
              exp.snapshot?.implementationManifest?.contentHash ?? null,
            mode: this.runtime.mode,
            billingBasis: this.runtime.billingBasis,
            models: this.runtime.capabilities.map((c) => ({
              selection: c.selection,
              resolvedModelVersion: null,
            })),
            modelVersionNote:
              "Alias recorded; resolved vendor version unavailable without an authoritative response",
            priceVersion: this.runtime.prices.version,
          }),
        ],
      );
      await db.query(
        "INSERT INTO workbench_settings(investigation_id,strategy,scenario,context_mode) VALUES($1,$2,$3,$4)",
        [runId, arm.strategy, "normal", arm.contextMode],
      );
      await db.query("COMMIT");
      created = true;
      const work = service.run(runId).finally(async () => {
        await this.pool.query(
          "UPDATE evaluation_runs SET finished_at=now() WHERE run_id=$1",
          [runId],
        );
        this.active.delete(runId);
      });
      this.active.set(runId, work);
      void work.catch(() => {});
    } catch (e) {
      if (!created) await db.query("ROLLBACK");
      throw e;
    } finally {
      db.release();
    }
    return { runId };
  }
  async wait(runId: string): Promise<void> {
    await this.active.get(runId);
  }
  async getEvaluationResult(runId: string): Promise<unknown> {
    const r = (
      await this.pool.query(
        "SELECT e.*,i.status,i.report,i.scope FROM evaluation_runs e JOIN investigations i ON i.id=e.run_id WHERE e.run_id=$1",
        [runId],
      )
    ).rows[0];
    if (!r) throw Error("Unknown evaluation run");
    const rows = (
      await this.pool.query(
        "SELECT kind,status,actual_units FROM budget_attempts WHERE account_id=$1",
        [runId],
      )
    ).rows;
    const unknown = rows.some(
      (a) => a.status === "unknown" || a.status === "reserved",
    );
    const pending = ["queued", "running"].includes(r.status);
    const expense = rows
      .filter((a) => a.kind !== "judge" && a.status === "settled")
      .reduce((n, a) => n + BigInt(a.actual_units), 0n);
    const judge = rows
      .filter((a) => a.kind === "judge" && a.status === "settled")
      .reduce((n, a) => n + BigInt(a.actual_units), 0n);
    const implementationMatches = Boolean(
      r.execution_manifest?.implementation?.contentHash &&
        r.execution_manifest.implementation.contentHash ===
          r.execution_manifest.experimentImplementationHash,
    );
    const protocolValid = r.scope.revision === 1 && implementationMatches;
    const reportHash = digest(r.report),
      review = (
        await this.pool.query(
          "SELECT * FROM evaluation_reviews WHERE run_id=$1 AND report_hash=$2 ORDER BY seq DESC LIMIT 1",
          [runId, reportHash],
        )
      ).rows[0];
    return {
      seed_count: r.arm_snapshot?.memoryEnabled
        ? (r.case_snapshot?.memorySeeds?.length ?? 0)
        : 0,
      protocol_valid: protocolValid,
      implementation_matches: implementationMatches,
      execution_manifest: r.execution_manifest ?? null,
      execution_mode: r.execution_manifest
        ? r.execution_manifest.mode === "real"
          ? "real"
          : "test"
        : "legacy-unknown",
      billing_basis: r.execution_manifest?.billingBasis ?? "legacy-unknown",
      report_hash: reportHash,
      category: r.case_snapshot?.category,
      context_mode: r.arm_snapshot?.contextMode,
      truth_reviewed: r.case_snapshot?.truth_reviewed ?? false,
      rubric: r.case_snapshot?.rubric,
      review: review
        ? {
            actor: review.actor,
            criteria: review.criteria,
            notes: review.notes,
            created_at: review.created_at,
          }
        : null,
      state: pending ? "pending" : unknown ? "unknown" : "finished",
      run_id: runId,
      case_id: r.case_id,
      source_family: r.source_family,
      split: r.split,
      arm: r.arm,
      repeat: r.repeat,
      expense: unknown ? null : expense.toString(),
      known_expense: expense.toString(),
      judge_expense: judge.toString(),
      passed:
        review && protocolValid
          ? rubricKeys.every((k) => review.criteria[k] === true)
          : null,
      grading: review
        ? "explicit-review"
        : "requires explicit reviewed rubric result",
      latency: r.finished_at
        ? r.finished_at.getTime() - r.started_at.getTime()
        : null,
      evidence_errors: review ? (review.criteria.evidence ? 0 : 1) : null,
      config_hash: r.config_hash,
      report: r.report,
    };
  }
  private async frozenCatalog() {
    const catalog = await loadCatalog(this.projectRoot);
    const implementationManifest = await this.implementation;
    if (this.runtime.mode === "demo") {
      const { configHash, ...base } = catalog;
      return {
        ...base,
        implementationManifest,
        configHash: digest({
          ...base,
          implementationHash: implementationManifest.contentHash,
        }),
      };
    }
    const { configHash, ...base } = catalog;
    const snapshot = {
      ...base,
      mode: "real",
      pricesVersion: this.runtime.prices.version,
      providerPrices: this.runtime.prices,
      models: this.runtime.capabilities.map((c) => c.selection),
      billingBasis: this.runtime.billingBasis,
      contextExperiment: this.runtime.contextExperiment ?? null,
      implementationManifest,
    };
    return {
      ...snapshot,
      configHash: digest({
        ...snapshot,
        implementationManifest: implementationManifest.contentHash,
      }),
    };
  }
  async catalog() {
    const c = await this.frozenCatalog();
    return {
      configHash: c.configHash,
      arms: c.arms,
      rubricKeys,
      cases: c.cases.map(({ materials, ...x }) => ({
        ...x,
        materialCount: materials.length,
      })),
    };
  }
  async review(
    runId: string,
    data: {
      reportHash: string;
      actor: string;
      criteria: Record<string, boolean>;
      notes: string;
    },
  ) {
    if (
      !data.actor?.trim() ||
      data.actor.length > 100 ||
      !data.notes?.trim() ||
      data.notes.length > 4000 ||
      Object.keys(data.criteria ?? {}).length !== rubricKeys.length ||
      rubricKeys.some((k) => typeof data.criteria[k] !== "boolean")
    )
      throw Error("Complete explicit rubric and reviewer required");
    return transaction(this.pool, async (db) => {
      const r = (
        await db.query(
          "SELECT e.*,i.report,i.status,i.scope FROM evaluation_runs e JOIN investigations i ON i.id=e.run_id WHERE e.run_id=$1 FOR UPDATE OF i",
          [runId],
        )
      ).rows[0];
      if (
        !r ||
        r.scope.revision !== 1 ||
        ["running", "queued"].includes(r.status) ||
        digest(r.report) !== data.reportHash
      )
        throw Error("Report changed or still running");
      await db.query(
        "INSERT INTO evaluation_reviews(run_id,report_hash,rubric_hash,actor,criteria,notes) VALUES($1,$2,$3,$4,$5::jsonb,$6)",
        [
          runId,
          data.reportHash,
          digest(r.case_snapshot?.rubric),
          redact(data.actor),
          JSON.stringify(data.criteria),
          redact(data.notes),
        ],
      );
    });
  }
  async results(experimentId: string) {
    const rows = (
      await this.pool.query(
        "SELECT run_id FROM evaluation_runs WHERE experiment_id=$1 ORDER BY started_at",
        [experimentId],
      )
    ).rows;
    return Promise.all(rows.map((r) => this.getEvaluationResult(r.run_id)));
  }
}
