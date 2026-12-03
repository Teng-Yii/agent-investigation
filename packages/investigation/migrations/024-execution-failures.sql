-- Per-attempt diagnostics are append-only; historical tasks remain unchanged.
CREATE TABLE IF NOT EXISTS task_failures (
 task_id uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 attempt_id uuid NOT NULL, scope_revision integer NOT NULL, detail jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(task_id,attempt_id)
);
