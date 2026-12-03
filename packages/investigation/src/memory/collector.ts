import type { Context } from "@deepseek-ai/cordis";
import "@deepseek-ai/dsh-session-persistence";
import { SessionId } from "@deepseek-ai/dsh-session";
import type { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { ObservationStore } from "./observations.js";
import { ExperienceStore } from "./experience.js";
export class ObservationCollector {
  constructor(
    private readonly ctx: Context,
    private readonly pool: Pool,
  ) {}
  async enqueue(investigationId: string, revision: number): Promise<void> {
    await this.pool.query(
      `INSERT INTO memory_jobs(investigation_id,scope_revision) VALUES($1,$2)
 ON CONFLICT(investigation_id,scope_revision) DO UPDATE SET requested_seq=memory_jobs.requested_seq+1,status=CASE WHEN memory_jobs.status='running' THEN 'running' ELSE 'queued' END,next_attempt_at=now(),error=NULL`,
      [investigationId, revision],
    );
  }
  async drain(): Promise<void> {
    for (let count = 0; count < 20; count++) {
      const lease = randomUUID();
      const job = (
        await this.pool.query(
          `WITH candidate AS (SELECT investigation_id,scope_revision FROM memory_jobs WHERE (status IN ('queued','failed') AND next_attempt_at<=now()) OR (status='running' AND lease_expires<now()) ORDER BY investigation_id,scope_revision FOR UPDATE SKIP LOCKED LIMIT 1)
   UPDATE memory_jobs j SET status='running',lease_id=$1,lease_expires=now()+interval '30 seconds' FROM candidate c WHERE j.investigation_id=c.investigation_id AND j.scope_revision=c.scope_revision RETURNING j.*`,
          [lease],
        )
      ).rows[0];
      if (!job) return;
      try {
        const sessions = (
          await this.pool.query(
            "SELECT session_id FROM investigation_sessions WHERE investigation_id=$1 AND scope_revision=$2",
            [job.investigation_id, job.scope_revision],
          )
        ).rows;
        for (const session of sessions) {
          const handle = await this.ctx.sessionPersistence.open(
            SessionId(session.session_id),
            "read",
          );
          try {
            const { events } = await handle.read();
            const privateCalls = new Set(
              events.flatMap((event) =>
                event.type === "tool/call" &&
                event.data.name === "memory_global"
                  ? [event.data.callId]
                  : [],
              ),
            );
            for (const event of events) {
              // The consumption receipt already records the version. Never copy the owner's
              // method body into working observations of the destination project.
              if (
                event.type === "tool/result" &&
                privateCalls.has(event.data.message.toolCallId)
              )
                continue;
              if (
                [
                  "assistant/message",
                  "assistant/attempt",
                  "tool/result",
                ].includes(event.type)
              )
                await new ObservationStore(this.pool).captureObservation({
                  eventId: `${session.session_id}:${event.seq}`,
                  sessionId: session.session_id,
                  kind: event.type,
                  payload: event.data,
                });
            }
          } finally {
            await handle.close();
          }
        }
        const inv = (
          await this.pool.query(
            "SELECT status,scope,report FROM investigations WHERE id=$1",
            [job.investigation_id],
          )
        ).rows[0];
        if (
          inv &&
          inv.scope.revision === job.scope_revision &&
          ["completed", "partial"].includes(inv.status) &&
          [
            ...(inv.report?.facts ?? []),
            ...(inv.report?.hypotheses ?? []),
          ].some((c) => c.evidence?.length)
        )
          await new ExperienceStore(this.pool).draftExperience(
            job.investigation_id,
          );
        await this.pool.query(
          "UPDATE memory_jobs SET processed_seq=GREATEST(processed_seq,$4),status=CASE WHEN requested_seq>$4 THEN 'queued' ELSE 'done' END,error=NULL WHERE investigation_id=$1 AND scope_revision=$2 AND lease_id=$3",
          [job.investigation_id, job.scope_revision, lease, job.requested_seq],
        );
      } catch {
        await this.pool.query(
          "UPDATE memory_jobs SET status='failed',error='Observation capture incomplete; source availability requires checking',attempts=attempts+1,next_attempt_at=now()+interval '1 second'*LEAST(30,POWER(2,LEAST(attempts,5))) WHERE investigation_id=$1 AND scope_revision=$2 AND lease_id=$3",
          [job.investigation_id, job.scope_revision, lease],
        );
        continue;
      }
    }
  }
}
