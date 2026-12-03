CREATE TABLE IF NOT EXISTS workbench_settings (investigation_id text PRIMARY KEY REFERENCES investigations(id) ON DELETE CASCADE,strategy text NOT NULL,scenario text NOT NULL);
CREATE TABLE IF NOT EXISTS workbench_events (seq bigserial PRIMARY KEY,investigation_id text,kind text NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
