import { transaction } from "../db/transaction.js";
import { normalizeScope } from "../investigation/scope.js";
import { scopeReady } from "../report/validate.js";
import type { Scope } from "../investigation/types.js";
import type { Pool, PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { redact } from "../materials/store.js";
export interface InputEvent {
  id: string;
  seq: string;
  investigation_id: string;
  kind: string;
  payload: Record<string, unknown>;
}
export class Outbox {
  constructor(private readonly pool: Pool) {}
  async submit(
    id: string,
    kind: "cancel" | "correction" | "message" | "materials" | "budget",
    payload: Record<string, unknown>,
    eventId = randomUUID(),
    client?: PoolClient,
  ): Promise<string> {
    if (
      !["cancel", "correction", "message", "materials", "budget"].includes(kind)
    )
      throw new Error("Invalid input kind");
    if (
      kind === "message" &&
      (typeof payload.text !== "string" ||
        !payload.text.trim() ||
        payload.text.length > 8000)
    )
      throw new Error("Invalid follow-up message");
    if (kind === "correction" && !scopeReady(payload.scope as Scope))
      throw new Error("Incomplete scope");
    if (
      kind === "materials" &&
      (!Array.isArray(payload.materialIds) ||
        payload.materialIds.length > 20 ||
        new Set(payload.materialIds).size !== payload.materialIds.length ||
        !payload.materialIds.every(
          (id) => typeof id === "string" && /^[a-f0-9-]{36}$/.test(id),
        ) ||
        !Number.isSafeInteger(payload.revision))
    )
      throw Error("Invalid replacement materials");
    if (
      kind === "budget" &&
      (!/^\d{1,15}$/.test(String(payload.limitUnits)) ||
        !/^\d{1,15}$/.test(String(payload.previousLimit)))
    )
      throw Error("Invalid budget increase");
    const safe =
      kind === "cancel"
        ? {}
        : kind === "message"
          ? { text: redact(String(payload.text)) }
          : kind === "correction"
            ? { scope: normalizeScope(payload.scope) }
            : payload;
    const priority = kind === "cancel" ? -1 : kind === "correction" ? 0 : 10;
    const result = await (client ?? this.pool).query(
      "INSERT INTO investigation_outbox(id,investigation_id,kind,priority,payload) VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT(id) DO NOTHING RETURNING id",
      [eventId, id, `input.${kind}`, priority, JSON.stringify(safe)],
    );
    if (!result.rowCount) {
      const old = (
        await (client ?? this.pool).query<InputEvent>(
          "SELECT * FROM investigation_outbox WHERE id=$1",
          [eventId],
        )
      ).rows[0];
      if (
        !old ||
        old.investigation_id !== id ||
        old.kind !== `input.${kind}` ||
        !isDeepStrictEqual(old.payload, safe)
      )
        throw new Error("Conflicting input event");
    }
    return eventId;
  }
  async pendingInputs(id: string): Promise<InputEvent[]> {
    return (
      await this.pool.query<InputEvent>(
        "SELECT id,seq,investigation_id,kind,payload FROM investigation_outbox WHERE investigation_id=$1 AND kind LIKE 'input.%' AND processed_at IS NULL ORDER BY priority,seq",
        [id],
      )
    ).rows;
  }
  async pendingCancellations(id: string): Promise<InputEvent[]> {
    return (
      await this.pool.query<InputEvent>(
        "SELECT id,seq,investigation_id,kind,payload FROM investigation_outbox WHERE investigation_id=$1 AND kind='runtime.cancel' AND processed_at IS NULL ORDER BY seq",
        [id],
      )
    ).rows;
  }
  /** Handler must perform only SQL through this client; no remote model or tool side effects. */
  async consume(
    id: string,
    consumer: string,
    handler: (db: PoolClient, event: InputEvent) => Promise<void>,
    client?: PoolClient,
  ): Promise<boolean> {
    const consume = async (db: PoolClient) => {
      const row = (
        await db.query<InputEvent>(
          "SELECT * FROM investigation_outbox WHERE id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (!row) throw new Error("Unknown event");
      const receipt = await db.query(
        "SELECT 1 FROM outbox_receipts WHERE event_id=$1 AND consumer=$2",
        [id, consumer],
      );
      if (receipt.rowCount) {
        return false;
      }
      await handler(db, row);
      await db.query(
        "INSERT INTO outbox_receipts(event_id,consumer) VALUES($1,$2)",
        [id, consumer],
      );
      await db.query(
        "UPDATE investigation_outbox SET processed_at=now() WHERE id=$1",
        [id],
      );
      return true;
    };
    return client ? consume(client) : transaction(this.pool, consume);
  }
}
