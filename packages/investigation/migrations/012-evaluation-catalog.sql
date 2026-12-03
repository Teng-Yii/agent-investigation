ALTER TABLE evaluation_experiments ADD COLUMN IF NOT EXISTS snapshot jsonb;
ALTER TABLE evaluation_runs ADD COLUMN IF NOT EXISTS case_snapshot jsonb;
ALTER TABLE evaluation_runs ADD COLUMN IF NOT EXISTS arm_snapshot jsonb;
CREATE TABLE IF NOT EXISTS evaluation_reviews(seq bigserial PRIMARY KEY,run_id text NOT NULL REFERENCES evaluation_runs(run_id) ON DELETE CASCADE,report_hash text NOT NULL,rubric_hash text NOT NULL,actor text NOT NULL,criteria jsonb NOT NULL,notes text NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
