import type { Pool } from "pg";
import { randomUUID, createHash } from "node:crypto";
import { redactValue } from "../materials/redaction.js";
import type { RuntimeEvent } from "../runtime/port.js";
export class ObservationStore {
  constructor(private readonly pool: Pool) {}
  async captureObservation(event: RuntimeEvent): Promise<string> {
    if (
      !["assistant/message", "assistant/attempt", "tool/result"].includes(
        event.kind,
      )
    )
      throw new Error("Unsupported observation event");
    const binding = (
      await this.pool.query(
        "SELECT s.investigation_id,s.scope_revision,i.scope FROM investigation_sessions s JOIN investigations i ON i.id=s.investigation_id WHERE s.session_id=$1",
        [event.sessionId],
      )
    ).rows[0];
    if (!binding) throw new Error("Unbound observation source");
    const safe = JSON.stringify(redactValue(event.payload ?? null)),
      hash = createHash("sha256").update(safe).digest("hex"),
      id = randomUUID();
    const active = binding.scope_revision === binding.scope.revision;
    const inserted = await this.pool.query(
      "INSERT INTO memory_observations(id,investigation_id,session_id,source_event,source_hash,scope_revision,kind,summary,active) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(source_event) DO NOTHING RETURNING id",
      [
        id,
        binding.investigation_id,
        event.sessionId,
        event.eventId,
        hash,
        binding.scope_revision,
        event.kind,
        safe.slice(0, 2000),
        active,
      ],
    );
    if (inserted.rows[0]) return id;
    const previous = (
      await this.pool.query(
        "SELECT id,session_id,source_hash,kind FROM memory_observations WHERE source_event=$1",
        [event.eventId],
      )
    ).rows[0];
    if (
      !previous ||
      previous.session_id !== event.sessionId ||
      previous.source_hash !== hash ||
      previous.kind !== event.kind
    )
      throw new Error("Conflicting observation event");
    return previous.id;
  }
  async list(investigationId: string): Promise<unknown[]> {
    return (
      await this.pool.query(
        "SELECT id,session_id,source_event,scope_revision,kind,summary,state,created_at FROM memory_observations WHERE investigation_id=$1 ORDER BY created_at,id LIMIT 100",
        [investigationId],
      )
    ).rows;
  }
}
