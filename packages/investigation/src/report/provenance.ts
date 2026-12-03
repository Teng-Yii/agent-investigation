import type { Pool } from "pg";
import type { Context } from "@deepseek-ai/cordis";
import "@deepseek-ai/dsh-session-persistence";
import { SessionId } from "@deepseek-ai/dsh-session";
import { globalUsable } from "../personal/global-memory-sql.js";
import { eligibleSql } from "../memory/search.js";
export interface ToolReceipt {
  callSeq: number;
  resultSeq?: number;
  tool: string;
  state: "returned" | "error" | "no-result";
}
export interface EvidenceProvenance {
  source: "server-records";
  scopeRevision: number;
  support: "not-reviewed";
  incomplete: boolean;
  sessions: { id: string; available: boolean; tools: ToolReceipt[] }[];
  globalMethods?: { returned: number; usable: number };
  memories: { id: string; revision: number; usable: boolean }[];
}
/** Receipt presence only: returned does NOT prove successful business effect. */
export function projectTools(events: readonly any[]) {
  let incomplete = events.length > 1000;
  const calls = new Map<string, ToolReceipt>();
  for (const event of events.slice(-1000)) {
    if (event.type === "tool/call") {
      const { callId, name } = event.data ?? {};
      if (
        typeof callId !== "string" ||
        typeof name !== "string" ||
        !Number.isSafeInteger(event.seq)
      ) {
        incomplete = true;
        continue;
      }
      if (calls.has(callId)) {
        incomplete = true;
        continue;
      }
      calls.set(callId, {
        callSeq: event.seq,
        tool: /^[a-zA-Z0-9_-]{1,80}$/.test(name) ? name : "unknown-tool",
        state: "no-result",
      });
    } else if (event.type === "tool/result") {
      const m = event.data?.message,
        c = calls.get(m?.toolCallId);
      if (!c || c.resultSeq !== undefined || !Number.isSafeInteger(event.seq)) {
        incomplete = true;
        continue;
      }
      c.resultSeq = event.seq;
      c.state = m.isError === true ? "error" : "returned";
    }
  }
  if (calls.size > 100) incomplete = true;
  return { tools: [...calls.values()].slice(-100), incomplete };
}
export type ReadSessionEvents = (sessionId: string) => Promise<readonly any[]>;
export function sessionEventReader(ctx: Context): ReadSessionEvents {
  return async (id) => {
    const handle = await ctx.sessionPersistence.open(SessionId(id), "read");
    try {
      return (await handle.read()).events;
    } finally {
      await handle.close();
    }
  };
}
export class ProvenanceReader {
  constructor(
    private pool: Pool,
    private readEvents: ReadSessionEvents,
  ) {}
  async read(id: string, revision: number): Promise<EvidenceProvenance> {
    const result: EvidenceProvenance = {
      source: "server-records",
      scopeRevision: revision,
      support: "not-reviewed",
      incomplete: false,
      sessions: [],
      memories: [],
    };
    const current = async () =>
      Number(
        (
          await this.pool.query(
            "SELECT scope->>'revision' AS revision FROM investigations WHERE id=$1",
            [id],
          )
        ).rows[0]?.revision,
      ) === revision;
    if (!(await current())) {
      result.incomplete = true;
      return result;
    }
    const sessions = (
      await this.pool.query(
        "SELECT session_id FROM investigation_sessions WHERE investigation_id=$1 AND scope_revision=$2 ORDER BY session_id LIMIT 21",
        [id, revision],
      )
    ).rows;
    result.incomplete = sessions.length > 20;
    for (const row of sessions.slice(0, 20)) {
      try {
        const projected = projectTools(await this.readEvents(row.session_id));
        result.incomplete ||= projected.incomplete;
        result.sessions.push({
          id: row.session_id,
          available: true,
          tools: projected.tools,
        });
      } catch {
        result.incomplete = true;
        result.sessions.push({
          id: row.session_id,
          available: false,
          tools: [],
        });
      }
    }
    const memories = (
      await this.pool.query(
        `SELECT DISTINCT c.experience_id AS id,c.revision,COALESCE(e.revision=c.revision AND (${eligibleSql}),false) AS usable FROM memory_consumptions c JOIN investigation_sessions s ON s.session_id=c.session_id LEFT JOIN memory_experiences e ON e.id=c.experience_id LEFT JOIN investigations origin ON origin.id=e.investigation_id WHERE s.investigation_id=$1 AND s.scope_revision=$2 ORDER BY c.experience_id,c.revision LIMIT 101`,
        [id, revision],
      )
    ).rows;
    result.incomplete ||= memories.length > 100;
    result.memories = memories.slice(0, 100);
    const globals = (
      await this.pool.query<{ returned: number; usable: number }>(
        `SELECT count(*)::int AS returned,count(*) FILTER(WHERE usable)::int AS usable FROM (
        SELECT DISTINCT g.id,c.revision,(g.revision=c.revision AND ${globalUsable}) AS usable
        FROM investigation_sessions s JOIN global_memory_consumptions c ON c.session_id=s.session_id
        JOIN personal_global_memory g ON g.id=c.memory_id WHERE s.investigation_id=$1 AND s.scope_revision=$2) seen`,
        [id, revision],
      )
    ).rows[0];
    if (!(await current()))
      return { ...result, incomplete: true, sessions: [], memories: [] };
    if (globals.returned) result.globalMethods = globals;
    return result;
  }
}
