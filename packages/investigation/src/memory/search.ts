import type { Pool } from "pg";
import type { Scope, EvidenceRef } from "../investigation/types.js";
import { scopeReady } from "../report/validate.js";
import {
  applicability,
  confirmedSummary,
  confirmedSearchableSql,
} from "./knowledge.js";
export const eligibleSql = `e.status='confirmed' AND (origin.scope-'revision')=(e.scope-'revision') AND NOT EXISTS (
 SELECT 1 FROM jsonb_array_elements(e.evidence) AS refs(ref) WHERE NOT EXISTS (
  SELECT 1 FROM materials m WHERE m.id::text=refs.ref->>'materialId' AND NOT m.deleted
   AND m.hash=refs.ref->>'hash' AND m.revision::text=refs.ref->>'revision'
 ))`;
export interface ExperienceHit {
  id: string;
  revision: number;
  summary: string;
  outcomePreview: string;
  evidenceRefs: EvidenceRef[];
  evidenceCount: number;
  applicability: ReturnType<typeof applicability>;
  historical: true;
}
interface ExperienceRow {
  id: string;
  revision: number;
  outcome: string;
  evidence: EvidenceRef[];
  scope: Scope;
}

function experienceHit(r: ExperienceRow, scope: Scope): ExperienceHit {
  return {
    id: r.id,
    revision: r.revision,
    summary: confirmedSummary(r.scope, r.outcome).slice(0, 300),
    outcomePreview: r.outcome.slice(0, 300),
    evidenceRefs: r.evidence.slice(0, 3),
    evidenceCount: r.evidence.length,
    applicability: applicability(r.scope, scope),
    historical: true,
  };
}

export async function searchExperience(
  pool: Pool,
  scope: Scope,
  query: string,
): Promise<ExperienceHit[]> {
  if (
    !scopeReady(scope) ||
    typeof query !== "string" ||
    !query.trim() ||
    query.length > 200
  )
    throw new Error("Invalid memory search");
  const literal = query.trim().replace(/[\\%_]/g, (c) => "\\" + c);
  const { rows } = await pool.query<ExperienceRow>(
    `SELECT e.id,e.revision,e.summary,e.outcome,e.evidence,e.scope FROM memory_experiences e
 JOIN investigations origin ON origin.id=e.investigation_id JOIN memory_index idx ON idx.experience_id=e.id AND idx.revision=e.revision
 WHERE ${eligibleSql} AND e.scope->>'project'=$1 AND e.scope->>'environment'=$2
 AND idx.searchable ILIKE $3 AND ${confirmedSearchableSql} ILIKE $3 ORDER BY e.confirmed_at DESC,e.id LIMIT 5`,
    [scope.project, scope.environment, "%" + literal + "%"],
  );
  return rows.map((r) => experienceHit(r, scope));
}

export interface RecentExperienceHit extends ExperienceHit {
  discovery: "recent";
  relevance: "not_evaluated";
}

/** Bounded chronological discovery; never a keyword or semantic relevance match. */
export async function recentExperience(
  pool: Pool,
  scope: Scope,
): Promise<RecentExperienceHit[]> {
  if (!scopeReady(scope)) throw new Error("Invalid memory scope");
  const { rows } = await pool.query<ExperienceRow>(
    `SELECT e.id,e.revision,e.outcome,e.evidence,e.scope FROM memory_experiences e
 JOIN investigations origin ON origin.id=e.investigation_id
 WHERE ${eligibleSql} AND e.scope->>'project'=$1 AND e.scope->>'environment'=$2
 ORDER BY e.confirmed_at DESC,e.id LIMIT 5`,
    [scope.project, scope.environment],
  );
  return rows.map((r) => ({
    ...experienceHit(r, scope),
    discovery: "recent",
    relevance: "not_evaluated",
  }));
}

export interface ExperienceDetail {
  id: string;
  revision: number;
  summary: string;
  verifiedOutcome: string;
  evidenceRefs: EvidenceRef[];
  nextOffset: number | null;
  applicability: ReturnType<typeof applicability>;
  historical: true;
}
export async function readExperience(
  pool: Pool,
  scope: Scope,
  id: string,
  revision: number,
  offset = 0,
): Promise<ExperienceDetail> {
  if (
    !scopeReady(scope) ||
    !/^[0-9a-f-]{36}$/i.test(id) ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    throw new Error("Invalid experience detail request");
  const { rows } = await pool.query(
    `SELECT e.* FROM memory_experiences e JOIN investigations origin ON origin.id=e.investigation_id
 WHERE e.id=$1 AND e.revision=$2 AND ${eligibleSql} AND e.scope->>'project'=$3 AND e.scope->>'environment'=$4`,
    [id, revision, scope.project, scope.environment],
  );
  const e = rows[0];
  if (!e) throw new Error("Experience unavailable or revision changed");
  return {
    id: e.id,
    revision: e.revision,
    summary: confirmedSummary(e.scope, e.outcome),
    verifiedOutcome: e.outcome,
    evidenceRefs: e.evidence.slice(offset, offset + 20),
    nextOffset: offset + 20 < e.evidence.length ? offset + 20 : null,
    applicability: applicability(e.scope, scope),
    historical: true,
  };
}
