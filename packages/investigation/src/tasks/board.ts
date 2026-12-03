import { teamDispatchAllowed } from "../team/dispatch.js";
import type { Pool, PoolClient } from "pg";
import { transaction } from "../db/transaction.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { InputEvent } from "../events/outbox.js";
import type { Scope } from "../investigation/types.js";
import {
  materialInputs,
  roleMaterials,
  matchesMaterials,
} from "./report-contract.js";
import { normalizeScope } from "../investigation/scope.js";
import type {
  TaskSpec,
  Lease,
  Artifact,
  TaskRow,
  ScopeField,
} from "./types.js";
/** Worker tasks that may run at once for one investigation. */
export const MAX_RUNNING_TASKS = 2;
/** A claimed task expires unless its heartbeat renews the lease within this time. */
export const TASK_LEASE_MS = 120_000;
const MAX_FOLLOW_UPS = 20;
const fields: ScopeField[] = [
  "project",
  "environment",
  "version",
  "timeStart",
  "timeEnd",
];
type Inv = { id: string; scope: Scope; status: string };
export class TaskBoard {
  constructor(
    private readonly pool: Pool,
    private readonly now: () => number = Date.now,
  ) {}
  private tx<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
    return transaction(this.pool, fn);
  }
  private async inv(db: PoolClient, id: string): Promise<Inv> {
    const { rows } = await db.query<Inv>(
      "SELECT id,scope,status FROM investigations WHERE id=$1 FOR UPDATE",
      [id],
    );
    if (!rows[0]) throw new Error("Unknown investigation");
    return rows[0];
  }
  private async task(db: PoolClient, id: string): Promise<TaskRow> {
    const { rows } = await db.query<TaskRow>(
      "SELECT * FROM tasks WHERE id=$1 FOR UPDATE",
      [id],
    );
    if (!rows[0]) throw new Error("Unknown task");
    return rows[0];
  }
  private async event(
    db: PoolClient,
    id: string,
    kind: string,
    payload: unknown,
    priority = 10,
  ): Promise<void> {
    await db.query(
      "INSERT INTO investigation_outbox(id,investigation_id,kind,priority,payload) VALUES($1,$2,$3,$4,$5::jsonb)",
      [randomUUID(), id, kind, priority, JSON.stringify(payload)],
    );
  }
  async enqueueTask(spec: TaskSpec): Promise<string> {
    return this.tx(async (db) => {
      const inv = await this.inv(db, spec.investigationId);
      if (inv.status === "cancelled")
        throw new Error("Investigation cancelled");
      if (inv.scope.revision !== spec.scopeRevision)
        throw new Error("Stale task scope");
      const deps = [...new Set(spec.dependsOn)].sort(),
        scopeDeps = [...new Set(spec.scopeDependencies ?? fields)].sort();
      if (scopeDeps.some((k) => !fields.includes(k)))
        throw new Error("Invalid scope dependency");
      if (deps.length) {
        const found = await db.query(
          "SELECT id FROM tasks WHERE id=ANY($1::uuid[]) AND investigation_id=$2",
          [deps, spec.investigationId],
        );
        if (found.rowCount !== deps.length)
          throw new Error("Invalid task dependencies");
      }
      if (spec.key) {
        const old = await db.query<TaskRow>(
          "SELECT * FROM tasks WHERE investigation_id=$1 AND request_key=$2",
          [spec.investigationId, spec.key],
        );
        if (old.rows[0]) {
          const row = old.rows[0];
          if (
            row.role !== spec.role ||
            row.scope_revision !== spec.scopeRevision ||
            !isDeepStrictEqual(row.depends_on, deps) ||
            !isDeepStrictEqual(row.scope_dependencies, scopeDeps)
          )
            throw new Error("Conflicting task key");
          return row.id;
        }
      }
      const id = randomUUID();
      await db.query(
        "INSERT INTO tasks(id,investigation_id,role,scope_revision,depends_on,scope_dependencies,request_key) VALUES($1,$2,$3,$4,$5::uuid[],$6::text[],$7)",
        [
          id,
          spec.investigationId,
          spec.role,
          spec.scopeRevision,
          deps,
          scopeDeps,
          spec.key ?? null,
        ],
      );
      await this.event(db, spec.investigationId, "task.queued", {
        taskId: id,
        scopeRevision: spec.scopeRevision,
      });
      return id;
    });
  }
  async claimTask(id: string, workerId: string): Promise<Lease> {
    return this.tx(async (db) => {
      const lookup = await db.query<TaskRow>(
        "SELECT * FROM tasks WHERE id=$1",
        [id],
      );
      if (!lookup.rows[0]) throw new Error("Unknown task");
      const inv = await this.inv(db, lookup.rows[0].investigation_id);
      const task = await this.task(db, id);
      if (inv.status === "cancelled")
        throw new Error("Investigation cancelled");
      if (
        task.status === "running" &&
        task.lease_expires!.getTime() <= this.now()
      )
        throw new Error("Expired lease requires reconciliation");
      if (
        task.status !== "queued" ||
        task.scope_revision !== inv.scope.revision
      )
        throw new Error("Task is not claimable");
      if (task.depends_on.length) {
        const deps = await db.query(
          "SELECT count(*)::int AS n FROM tasks WHERE id=ANY($1::uuid[]) AND status='succeeded'",
          [task.depends_on],
        );
        if (deps.rows[0].n !== task.depends_on.length)
          throw new Error("Task dependencies incomplete");
      }
      const active = await db.query(
        "SELECT count(*)::int AS n FROM tasks WHERE investigation_id=$1 AND status='running'",
        [inv.id],
      );
      if (active.rows[0].n >= MAX_RUNNING_TASKS)
        throw new Error("Investigation concurrency limit reached");
      const lease: Lease = {
        taskId: id,
        workerId,
        leaseId: randomUUID(),
        attemptId: randomUUID(),
        expiry: this.now() + TASK_LEASE_MS,
        scopeRevision: task.scope_revision,
      };
      await db.query(
        "UPDATE tasks SET status='running',lease_id=$2,lease_owner=$3,lease_expires=$4,attempt_id=$5 WHERE id=$1",
        [id, lease.leaseId, workerId, new Date(lease.expiry), lease.attemptId],
      );
      await this.event(db, inv.id, "task.claimed", lease);
      return lease;
    });
  }
  async heartbeat(lease: Lease): Promise<boolean> {
    const result = await this.pool.query(
      "UPDATE tasks SET lease_expires=$2 WHERE id=$1 AND status='running' AND lease_id=$3 AND attempt_id=$4 AND lease_expires>$5",
      [
        lease.taskId,
        new Date(this.now() + TASK_LEASE_MS),
        lease.leaseId,
        lease.attemptId,
        new Date(this.now()),
      ],
    );
    return !!result.rowCount;
  }
  async acceptArtifact(
    lease: Lease,
    artifact: Artifact,
  ): Promise<"accepted" | "stale"> {
    return this.tx(async (db) => {
      const lookup = await db.query<TaskRow>(
        "SELECT * FROM tasks WHERE id=$1",
        [lease.taskId],
      );
      if (!lookup.rows[0]) return "stale";
      const inv = await this.inv(db, lookup.rows[0].investigation_id),
        task = await this.task(db, lease.taskId);
      const existing = await db.query(
        "SELECT payload,valid,scope_revision FROM task_artifacts WHERE task_id=$1 AND attempt_id=$2",
        [lease.taskId, lease.attemptId],
      );
      if (
        existing.rows[0]?.valid &&
        task.status === "succeeded" &&
        existing.rows[0].scope_revision === inv.scope.revision
      ) {
        if (!isDeepStrictEqual(existing.rows[0].payload, artifact))
          throw new Error("Conflicting artifact replay");
        return "accepted";
      }
      if (
        inv.status === "cancelled" ||
        task.status !== "running" ||
        task.lease_id !== lease.leaseId ||
        task.attempt_id !== lease.attemptId ||
        task.lease_owner !== lease.workerId ||
        !task.lease_expires ||
        task.lease_expires.getTime() <= this.now() ||
        task.scope_revision !== inv.scope.revision ||
        artifact.scopeRevision !== task.scope_revision ||
        artifact.taskId !== task.id ||
        artifact.attemptId !== task.attempt_id
      )
        return "stale";
      if (!(await teamDispatchAllowed(db, inv.id, { allowUnbound: true })))
        return "stale";
      await db.query(
        "INSERT INTO task_artifacts(task_id,attempt_id,scope_revision,original_scope_revision,payload) VALUES($1,$2,$3,$3,$4::jsonb)",
        [
          task.id,
          lease.attemptId,
          task.scope_revision,
          JSON.stringify(artifact),
        ],
      );
      await db.query("UPDATE tasks SET status='succeeded' WHERE id=$1", [
        task.id,
      ]);
      await this.event(db, inv.id, "task.succeeded", {
        taskId: task.id,
        attemptId: lease.attemptId,
      });
      return "accepted";
    });
  }
  async reviseScope(id: string, next: Scope): Promise<void> {
    await this.tx((db) => this.applyScope(db, id, next));
  }
  private async applyScope(
    db: PoolClient,
    id: string,
    next: Scope,
    forceAll = false,
  ): Promise<void> {
    next = normalizeScope(next);
    const inv = await this.inv(db, id);
    if (inv.status === "cancelled") throw new Error("Investigation cancelled");
    if (
      next.revision === inv.scope.revision &&
      isDeepStrictEqual(next, inv.scope)
    )
      return;
    if (next.revision !== inv.scope.revision + 1)
      throw new Error("Scope revision conflict");
    const changed = fields.filter((k) => inv.scope[k] !== next[k]);
    const { rows } = await db.query<TaskRow>(
      "SELECT * FROM tasks WHERE investigation_id=$1 FOR UPDATE",
      [id],
    );
    for (const task of rows) {
      const invalid =
        forceAll ||
        task.status === "running" ||
        task.scope_dependencies.some((k) => changed.includes(k));
      if (invalid) {
        await db.query(
          "UPDATE tasks SET status='invalidated' WHERE id=$1 AND status NOT IN ('cancelled','failed')",
          [task.id],
        );
        await db.query(
          "UPDATE task_artifacts SET valid=false WHERE task_id=$1",
          [task.id],
        );
      } else if (["succeeded", "queued"].includes(task.status)) {
        await db.query("UPDATE tasks SET scope_revision=$2 WHERE id=$1", [
          task.id,
          next.revision,
        ]);
        await db.query(
          "UPDATE task_artifacts SET scope_revision=$2 WHERE task_id=$1 AND valid",
          [task.id, next.revision],
        );
      }
    }
    await db.query(
      "UPDATE investigations SET scope=$2::jsonb,status='queued',report=NULL,error=NULL WHERE id=$1",
      [id, JSON.stringify(next)],
    );
    await this.event(db, id, "scope.changed", { scope: next }, 0);
  }
  async cancel(id: string): Promise<void> {
    await this.tx((db) => this.applyCancel(db, id));
  }
  private async applyCancel(db: PoolClient, id: string): Promise<void> {
    const inv = await this.inv(db, id);
    if (inv.status === "cancelled") return;
    await db.query("UPDATE investigations SET status='cancelled' WHERE id=$1", [
      id,
    ]);
    await db.query("UPDATE budget_accounts SET closed=true WHERE id=$1", [id]);
    await db.query(
      "UPDATE tasks SET status='cancelled' WHERE investigation_id=$1 AND status IN ('queued','running','waiting')",
      [id],
    );
    await this.event(db, id, "investigation.cancelled", {}, -1);
  }
  async recoverArtifact(id: string, artifact: Artifact): Promise<boolean> {
    return this.tx(async (db) => {
      const lookup = (
        await db.query<TaskRow>("SELECT * FROM tasks WHERE id=$1", [id])
      ).rows[0];
      if (!lookup) return false;
      const inv = await this.inv(db, lookup.investigation_id),
        task = await this.task(db, id);
      if (
        inv.status === "cancelled" ||
        !["running", "waiting"].includes(task.status) ||
        task.scope_revision !== inv.scope.revision ||
        artifact.scopeRevision !== inv.scope.revision ||
        artifact.taskId !== id ||
        artifact.attemptId !== task.attempt_id
      )
        return false;
      if (
        task.status === "running" &&
        task.lease_expires &&
        task.lease_expires.getTime() > this.now()
      )
        return false;
      if (!(await teamDispatchAllowed(db, inv.id, { allowUnbound: true })))
        return false;
      await db.query(
        "INSERT INTO task_artifacts(task_id,attempt_id,scope_revision,original_scope_revision,payload) VALUES($1,$2,$3,$3,$4::jsonb) ON CONFLICT(task_id,attempt_id) DO NOTHING",
        [
          id,
          artifact.attemptId,
          artifact.scopeRevision,
          JSON.stringify(artifact),
        ],
      );
      await db.query("UPDATE tasks SET status='succeeded' WHERE id=$1", [id]);
      await this.event(db, inv.id, "task.recovered", {
        taskId: id,
        attemptId: artifact.attemptId,
      });
      return true;
    });
  }
  async list(id: string): Promise<TaskRow[]> {
    return (
      await this.pool.query<TaskRow>(
        "SELECT * FROM tasks WHERE investigation_id=$1 ORDER BY id",
        [id],
      )
    ).rows;
  }

  async failTask(
    lease: Lease,
    waiting = false,
    failure?: import("../report/issues.js").ExecutionFailure,
  ): Promise<void> {
    await this.pool.query(
      "WITH failed AS (UPDATE tasks SET status=$2 WHERE id=$1 AND lease_id=$3 AND attempt_id=$4 AND status='running' RETURNING id,scope_revision) INSERT INTO task_failures(task_id,attempt_id,scope_revision,detail) SELECT id,$4,scope_revision,$5::jsonb FROM failed WHERE $5::jsonb IS NOT NULL ON CONFLICT(task_id,attempt_id) DO NOTHING",
      [
        lease.taskId,
        waiting ? "waiting" : "failed",
        lease.leaseId,
        lease.attemptId,
        failure ? JSON.stringify(failure) : null,
      ],
    );
  }

  async applyInput(
    db: PoolClient,
    event: InputEvent,
  ): Promise<"applied" | "ignored"> {
    const inv = await this.inv(db, event.investigation_id);
    if (inv.status === "cancelled") return "ignored";
    if (event.kind === "input.cancel") {
      await this.applyCancel(db, inv.id);
      return "applied";
    }
    if (event.kind === "input.correction") {
      await this.applyScope(db, inv.id, event.payload.scope as Scope);
      return "applied";
    }
    if (event.kind === "input.budget") {
      const account = (
        await db.query("SELECT * FROM budget_accounts WHERE id=$1 FOR UPDATE", [
          inv.id,
        ])
      ).rows[0];
      const next = BigInt(String(event.payload.limitUnits));
      if (
        account.closed ||
        account.frozen ||
        String(event.payload.previousLimit) !== account.limit_units ||
        next <= BigInt(account.limit_units)
      )
        throw Error("Invalid budget increase");
      await db.query(
        "UPDATE budget_accounts SET limit_units=$2,closing_units=$3 WHERE id=$1",
        [inv.id, next.toString(), (next / 10n).toString()],
      );
      await db.query(
        "INSERT INTO budget_adjustments(event_id,account_id,previous_units,next_units) VALUES($1,$2,$3,$4)",
        [event.id, inv.id, account.limit_units, next.toString()],
      );
      await this.applyScope(
        db,
        inv.id,
        { ...inv.scope, revision: inv.scope.revision + 1 },
        true,
      );
      return "applied";
    }
    if (event.kind === "input.materials") {
      if (event.payload.revision !== inv.scope.revision)
        throw Error("Scope revision conflict");
      const ids = event.payload.materialIds as string[];
      const found = (
        await db.query(
          "SELECT id FROM materials WHERE id=ANY($1::uuid[]) AND NOT deleted",
          [ids],
        )
      ).rows;
      if (found.length !== ids.length)
        throw Error("Invalid replacement materials");
      await this.applyScope(db, inv.id, {
        ...inv.scope,
        revision: inv.scope.revision + 1,
      });
      await db.query(
        "UPDATE investigations SET material_ids=$2::uuid[] WHERE id=$1",
        [inv.id, ids],
      );
      // Scope revision alone does not express changed material membership.
      // Invalidate affected roles in the same input transaction.
      const selected = materialInputs(
        (
          await db.query(
            "SELECT * FROM materials WHERE id=ANY($1::uuid[]) AND NOT deleted",
            [ids],
          )
        ).rows,
      );
      const tasks = (
        await db.query<TaskRow>(
          "SELECT * FROM tasks WHERE investigation_id=$1 FOR UPDATE",
          [inv.id],
        )
      ).rows;
      for (const task of tasks) {
        if (
          (task.role === "code" || task.role === "log") &&
          !matchesMaterials(
            task.request_key,
            roleMaterials(selected, task.role),
          )
        ) {
          await db.query(
            "UPDATE tasks SET status='invalidated' WHERE id=$1 AND status NOT IN ('cancelled','failed')",
            [task.id],
          );
          await db.query(
            "UPDATE task_artifacts SET valid=false WHERE task_id=$1",
            [task.id],
          );
        }
      }
      return "applied";
    }
    if (event.kind === "input.message") {
      const text = event.payload.text;
      if (typeof text !== "string" || !text.trim() || text.length > 8000)
        throw new Error("Invalid follow-up message");
      const count = (
        await db.query(
          "SELECT count(*)::int AS n FROM investigation_notes WHERE investigation_id=$1",
          [inv.id],
        )
      ).rows[0].n;
      if (count >= MAX_FOLLOW_UPS) throw new Error("Follow-up limit reached");
      const next = { ...inv.scope, revision: inv.scope.revision + 1 };
      await this.applyScope(db, inv.id, next, true);
      await db.query(
        "INSERT INTO investigation_notes(event_id,investigation_id,scope_revision,text) VALUES($1,$2,$3,$4) ON CONFLICT(event_id) DO NOTHING",
        [event.id, inv.id, next.revision, text],
      );
      return "applied";
    }
    throw new Error("Invalid input kind");
  }
}
