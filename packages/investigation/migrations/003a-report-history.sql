CREATE TABLE IF NOT EXISTS investigation_report_history (
 investigation_id text NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
 scope_revision integer NOT NULL, status text NOT NULL, report jsonb NOT NULL, error text,
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(investigation_id,scope_revision)
);
