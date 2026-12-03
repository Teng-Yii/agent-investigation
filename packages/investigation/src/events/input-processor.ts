import type { Pool } from "pg";
import { Outbox } from "./outbox.js";
import type { TaskBoard } from "../tasks/board.js";
export class InputProcessor {
  constructor(
    private readonly pool: Pool,
    private readonly board: TaskBoard,
    private readonly cancelRuntime: (
      id: string,
      runId: string | null,
    ) => Promise<void>,
  ) {}
  async drain(id: string): Promise<{ applied: string[]; ignored: string[] }> {
    const outbox = new Outbox(this.pool),
      result = { applied: [] as string[], ignored: [] as string[] };
    try {
      for (const event of await outbox.pendingInputs(id)) {
        let outcome: "applied" | "ignored" = "ignored";
        try {
          const consumed = await outbox.consume(
            event.id,
            "input-engine",
            async (db) => {
              const run = (
                await db.query(
                  "SELECT run_id FROM investigations WHERE id=$1 FOR UPDATE",
                  [id],
                )
              ).rows[0];
              outcome = await this.board.applyInput(db, event);
              if (outcome === "applied")
                await db.query(
                  "INSERT INTO investigation_outbox(id,investigation_id,kind,priority,payload) VALUES(gen_random_uuid(),$1,'runtime.cancel',-1,$2::jsonb)",
                  [
                    id,
                    JSON.stringify({
                      runId: run?.run_id ?? null,
                      inputEventId: event.id,
                    }),
                  ],
                );
            },
          );
          if (!consumed) continue;
        } catch (error) {
          const message =
            error instanceof Error ? error.message : "Unknown input failure";
          if (
            !/Scope revision conflict|Incomplete scope|Invalid follow-up|Follow-up limit|Invalid replacement materials|Invalid budget increase/.test(
              message,
            )
          )
            throw error;
          await outbox.consume(event.id, "input-engine", async (db) => {
            await db.query(
              "UPDATE investigation_outbox SET error=$2 WHERE id=$1",
              [event.id, message],
            );
          });
          outcome = "ignored";
        }
        if ((outcome as string) === "applied") {
          result.applied.push(event.id);
        } else result.ignored.push(event.id);
      }
    } finally {
      // A committed effect survives input failures and callback/ack crashes.
      // Cancellation is idempotent for this exact run, never the latest run.
      for (const effect of await outbox.pendingCancellations(id)) {
        await this.cancelRuntime(id, effect.payload.runId as string | null);
        await outbox.consume(effect.id, "runtime-cancel", async () => {});
      }
    }
    return result;
  }
}
