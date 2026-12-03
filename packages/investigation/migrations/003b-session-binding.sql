ALTER TABLE investigation_sessions ADD COLUMN IF NOT EXISTS attempt_id uuid;
ALTER TABLE investigation_sessions ADD COLUMN IF NOT EXISTS scope_revision integer NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS session_task_attempt ON investigation_sessions(task_id,attempt_id);
