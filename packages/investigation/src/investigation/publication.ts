import type { Pool } from "pg";
import { invalidMemoryAtRevisionSql } from "../memory/dependencies.js";
import { partialReport } from "../report/render.js";
import { teamDispatchAllowedSql } from "../team/dispatch.js";
import type { Report } from "./types.js";

const unauthorized = {
  ...partialReport("事项状态、项目权限或数据源授权已经变化，主报告未发布。"),
  nextChecks: ["核对事项状态、项目调查权限及本轮绑定的数据源。"],
};
const withdrawn = partialReport("已引用的历史经验失效，停止采用当前结论");

/** Use the same authorization decision for the published report and its history. */
export async function publishInvestigationReport(
  pool: Pool,
  publication: {
    id: string;
    revision: number;
    status: string;
    report: Report;
    error: string | null;
  } & (
    | { runId: string; recovery?: false }
    | { runId: string | null; recovery: true }
  ),
): Promise<void> {
  const {
    id,
    revision,
    runId,
    status,
    report,
    error,
    recovery = false,
  } = publication;
  const runKey = recovery ? "recovery:" + (runId ?? "none") : runId;
  await pool.query(
    `WITH checked AS (
      SELECT i.id,${teamDispatchAllowedSql("i.id", true)} AS allowed,(${invalidMemoryAtRevisionSql("$5")}) AS invalid_memory
      FROM investigations i WHERE i.id=$1
    ), verdict AS (
      SELECT id,
        CASE WHEN invalid_memory OR (NOT allowed AND $2::text<>'paused_budget') THEN 'waiting_user' ELSE $2 END AS status,
        CASE WHEN invalid_memory THEN $10::jsonb WHEN NOT allowed THEN $9::jsonb ELSE $3::jsonb END AS report,
        CASE WHEN invalid_memory THEN 'Consumed memory invalidated' WHEN NOT allowed THEN 'Investigation authorization changed' ELSE $4::text END AS error,
        invalid_memory OR NOT allowed AS withheld
      FROM checked
    ), saved AS (
      UPDATE investigations i SET status=v.status,report=v.report,error=v.error
      FROM verdict v
      WHERE i.id=v.id AND (i.scope->>'revision')::int=$5 AND i.run_id IS NOT DISTINCT FROM $6::uuid
        AND (i.status='running' OR ($8::boolean AND i.status IN ('queued','paused_budget')))
      RETURNING i.id
    ), history AS (
      INSERT INTO investigation_report_history(investigation_id,scope_revision,status,report,error,run_key,source_withdrawn)
      SELECT v.id,$5,CASE WHEN s.id IS NULL THEN 'stale' ELSE v.status END,v.report,v.error,$7::text,v.withheld
      FROM verdict v LEFT JOIN saved s ON s.id=v.id
      WHERE NOT $8::boolean OR s.id IS NOT NULL
      ON CONFLICT (investigation_id,scope_revision,run_key) DO NOTHING
      RETURNING investigation_id,source_withdrawn
    )
    INSERT INTO memory_jobs(investigation_id,scope_revision)
    SELECT investigation_id,$5 FROM history WHERE NOT source_withdrawn
    ON CONFLICT (investigation_id,scope_revision) DO UPDATE
      SET requested_seq=memory_jobs.requested_seq+1,status=CASE WHEN memory_jobs.status='running' THEN 'running' ELSE 'queued' END,next_attempt_at=now(),error=NULL
      WHERE NOT $8::boolean`,
    [
      id,
      status,
      JSON.stringify(report),
      error,
      revision,
      runId,
      runKey,
      recovery,
      JSON.stringify(unauthorized),
      JSON.stringify(withdrawn),
    ],
  );
}
