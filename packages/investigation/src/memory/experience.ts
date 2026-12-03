import { transaction } from "../db/transaction.js";
import {
  ExperienceConflict,
  assertViewedSource,
  reportHash,
  type ExperienceView,
} from "./version.js";
import { MemoryDependencies } from "./dependencies.js";
import type { Pool, PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Scope, Report, EvidenceRef } from "../investigation/types.js";
import { MaterialStore, redact } from "../materials/store.js";
import { validateReport } from "../report/validate.js";
import { confirmedSummary } from "./knowledge.js";
import {
  searchExperience,
  recentExperience,
  type RecentExperienceHit,
  readExperience,
  eligibleSql,
  type ExperienceHit,
  type ExperienceDetail,
} from "./search.js";
type Experience = {
  id: string;
  investigation_id: string;
  report_revision: number;
  report_hash: string | null;
  revision: number;
  status: string;
  scope: Scope;
  summary: string;
  outcome: string | null;
  evidence: EvidenceRef[];
};
export class ExperienceStore {
  constructor(private readonly pool: Pool) {}
  private tx<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
    return transaction(this.pool, fn);
  }
  private async revision(db: PoolClient, id: string): Promise<void> {
    const row = (
      await db.query("SELECT * FROM memory_experiences WHERE id=$1", [id])
    ).rows[0];
    await db.query(
      "INSERT INTO memory_revisions(experience_id,revision,snapshot) VALUES($1,$2,$3::jsonb)",
      [id, row.revision, JSON.stringify(row)],
    );
    await db.query(
      "INSERT INTO memory_pending(experience_id,requested_revision) VALUES($1,$2) ON CONFLICT(experience_id) DO UPDATE SET requested_revision=GREATEST(memory_pending.requested_revision,EXCLUDED.requested_revision)",
      [id, row.revision],
    );
  }
  async draftExperience(id: string, view?: ExperienceView): Promise<string> {
    if (await new MemoryDependencies(this.pool).invalid(id))
      throw Error("Consumed memory is invalid");
    const inv = (
      await this.pool.query("SELECT * FROM investigations WHERE id=$1", [id])
    ).rows[0];
    if (view) assertViewedSource(inv, view);
    if (!inv || !["completed", "partial"].includes(inv.status) || !inv.report)
      throw new Error("A validated report is required");
    const sourceHash = reportHash(inv.report);
    const report = inv.report as Report;
    if (
      !(
        await validateReport(
          report,
          inv.scope,
          new MaterialStore(this.pool),
          inv.material_ids,
        )
      ).valid
    )
      throw new Error("Report evidence is no longer valid");
    const evidence = [...report.facts, ...report.hypotheses].flatMap(
      (c) => c.evidence,
    );
    if (!evidence.length) throw new Error("No evidence for experience");
    const summary = redact(
      [
        ...report.facts.map(
          (c) =>
            `材料观察：${c.origin ? `[${c.origin.role}局部材料：${c.origin.materials.join("、")}] ` : ""}${c.text}`,
        ),
        ...report.hypotheses.map(
          (c) =>
            `待验证假设：${c.origin ? `[${c.origin.role}局部材料：${c.origin.materials.join("、")}] ` : ""}${c.text}`,
        ),
      ].join("\n"),
    ).slice(0, 4000);
    return this.tx(async (db) => {
      const current = (
        await db.query("SELECT * FROM investigations WHERE id=$1 FOR UPDATE", [
          id,
        ])
      ).rows[0];
      if (
        !current ||
        !["completed", "partial"].includes(current.status) ||
        !isDeepStrictEqual(current.scope, inv.scope) ||
        !isDeepStrictEqual(current.report, inv.report)
      )
        throw new ExperienceConflict();
      if (view) assertViewedSource(current, view);
      if (await new MemoryDependencies(db as unknown as Pool).invalid(id))
        throw new ExperienceConflict();
      const old = (
        await db.query(
          "SELECT id,revision,report_hash FROM memory_experiences WHERE investigation_id=$1 AND report_revision=$2",
          [id, inv.scope.revision],
        )
      ).rows[0];
      if (old) {
        if (
          old.report_hash !== sourceHash ||
          (view &&
            (view.experienceId !== old.id ||
              view.experienceRevision !== old.revision))
        )
          throw new ExperienceConflict();
        return old.id;
      }
      if (view && view.experienceId !== null) throw new ExperienceConflict();
      const experienceId = randomUUID();
      await db.query(
        "INSERT INTO memory_experiences(id,investigation_id,report_revision,scope,summary,evidence,report_hash) VALUES($1,$2,$3,$4::jsonb,$5,$6::jsonb,$7)",
        [
          experienceId,
          id,
          inv.scope.revision,
          JSON.stringify(inv.scope),
          summary,
          JSON.stringify(evidence),
          sourceHash,
        ],
      );
      await this.revision(db, experienceId);
      return experienceId;
    });
  }
  async confirmExperience(
    id: string,
    revision: number,
    confirmation: { actor: string; verifiedOutcome: string },
    view?: ExperienceView,
  ): Promise<void> {
    if (
      !confirmation.actor?.trim() ||
      confirmation.actor.length > 100 ||
      !confirmation.verifiedOutcome?.trim() ||
      confirmation.verifiedOutcome.length > 8000
    )
      throw new Error("Explicit human confirmation is required");
    const preview = (
      await this.pool.query<Experience>(
        "SELECT * FROM memory_experiences WHERE id=$1",
        [id],
      )
    ).rows[0];
    if (!preview) throw new ExperienceConflict();
    if (
      await new MemoryDependencies(this.pool).invalid(preview.investigation_id)
    )
      throw Error("Consumed memory is invalid");
    await this.tx(async (db) => {
      const sources = (
        await db.query(
          "SELECT id,hash,revision,deleted FROM materials WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE",
          [[...new Set(preview.evidence.map((r) => r.materialId))]],
        )
      ).rows;
      const origin = (
        await db.query("SELECT * FROM investigations WHERE id=$1 FOR SHARE", [
          preview.investigation_id,
        ])
      ).rows[0];
      const e = (
        await db.query<Experience>(
          "SELECT * FROM memory_experiences WHERE id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (!e || e.revision !== revision) throw new ExperienceConflict();
      if (view) {
        assertViewedSource(origin, view);
        if (
          e.investigation_id !== view.investigationId ||
          e.id !== view.experienceId ||
          e.revision !== view.experienceRevision
        )
          throw new ExperienceConflict();
      }
      if (
        !origin?.report ||
        !["completed", "partial"].includes(origin.status) ||
        e.report_hash !== reportHash(origin.report) ||
        e.report_revision !== origin.scope.revision ||
        (await new MemoryDependencies(db as unknown as Pool).invalid(
          e.investigation_id,
        ))
      )
        throw new ExperienceConflict();
      if (!origin || !isDeepStrictEqual(origin.scope, e.scope))
        throw new Error("Source scope changed");
      if (!isDeepStrictEqual(e.evidence, preview.evidence))
        throw new Error("Experience evidence revision conflict");
      for (const ref of e.evidence) {
        const m = sources.find((m) => m.id === ref.materialId);
        if (
          !m ||
          m.deleted ||
          m.hash !== ref.hash ||
          m.revision !== ref.revision
        )
          throw new Error("Source evidence unavailable");
      }
      await db.query(
        "UPDATE memory_experiences SET revision=revision+1,status='confirmed',outcome=$2,actor=$3,summary=$4,reason=NULL,confirmed_at=now() WHERE id=$1",
        [
          id,
          redact(confirmation.verifiedOutcome),
          redact(confirmation.actor),
          confirmedSummary(e.scope, confirmation.verifiedOutcome),
        ],
      );
      await this.revision(db, id);
    });
  }
  async retractExperience(
    id: string,
    revision: number,
    reason: string,
    view?: ExperienceView,
  ): Promise<void> {
    if (!reason.trim() || reason.length > 2000)
      throw new Error("Retraction reason required");
    await this.tx(async (db) => {
      if (view) {
        const origin = (
          await db.query("SELECT * FROM investigations WHERE id=$1 FOR SHARE", [
            view.investigationId,
          ])
        ).rows[0];
        assertViewedSource(origin, view);
      }
      const row = (
        await db.query<Experience>(
          "SELECT * FROM memory_experiences WHERE id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (!row || row.revision !== revision) throw new ExperienceConflict();
      if (
        view &&
        (row.investigation_id !== view.investigationId ||
          row.id !== view.experienceId ||
          row.revision !== view.experienceRevision ||
          row.status !== "confirmed" ||
          row.report_revision !== view.scopeRevision ||
          (row.report_hash !== null && row.report_hash !== view.reportHash))
      )
        throw new ExperienceConflict();
      await db.query(
        "UPDATE memory_experiences SET revision=revision+1,status='retracted',reason=$2 WHERE id=$1",
        [id, redact(reason)],
      );
      await this.revision(db, id);
    });
  }
  searchExperience(scope: Scope, query: string): Promise<ExperienceHit[]> {
    return searchExperience(this.pool, scope, query);
  }
  recentExperience(scope: Scope): Promise<RecentExperienceHit[]> {
    return recentExperience(this.pool, scope);
  }
  readExperience(
    scope: Scope,
    id: string,
    revision: number,
    offset = 0,
  ): Promise<ExperienceDetail> {
    return readExperience(this.pool, scope, id, revision, offset);
  }
  async list(): Promise<unknown[]> {
    return (
      await this.pool.query(
        `SELECT e.*,(${eligibleSql}) AS usable,p.requested_revision AS pending_revision FROM memory_experiences e JOIN investigations origin ON origin.id=e.investigation_id LEFT JOIN memory_pending p ON p.experience_id=e.id ORDER BY e.confirmed_at DESC NULLS LAST,e.id LIMIT 100`,
      )
    ).rows.map((e) => ({
      ...e,
      summary:
        e.status === "confirmed"
          ? confirmedSummary(e.scope, e.outcome)
          : e.summary,
    }));
  }
}
