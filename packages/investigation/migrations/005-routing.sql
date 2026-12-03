ALTER TABLE investigations ADD COLUMN IF NOT EXISTS run_id uuid;
ALTER TABLE investigations ADD COLUMN IF NOT EXISTS time_budget_ms integer NOT NULL DEFAULT 300000 CHECK(time_budget_ms>0);
ALTER TABLE investigations ADD COLUMN IF NOT EXISTS deadline_at timestamptz;
ALTER TABLE investigation_sessions ADD COLUMN IF NOT EXISTS run_id uuid;
ALTER TABLE investigation_report_history ADD COLUMN IF NOT EXISTS run_key text NOT NULL DEFAULT 'legacy';
ALTER TABLE investigation_report_history DROP CONSTRAINT IF EXISTS investigation_report_history_pkey;
ALTER TABLE investigation_report_history ADD PRIMARY KEY(investigation_id,scope_revision,run_key);
CREATE TABLE IF NOT EXISTS routing_decisions (
 seq bigserial PRIMARY KEY, investigation_id text NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
 task_key text NOT NULL, scope_revision integer NOT NULL, run_id uuid, strategy text NOT NULL,
 decision jsonb NOT NULL, signals jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
