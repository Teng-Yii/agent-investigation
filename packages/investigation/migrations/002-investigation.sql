CREATE TABLE IF NOT EXISTS materials (
 id uuid PRIMARY KEY, name text NOT NULL, content text NOT NULL, hash text NOT NULL,
 revision integer NOT NULL DEFAULT 1, scope jsonb NOT NULL, deleted boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS investigations (
 id text PRIMARY KEY REFERENCES budget_accounts(id) ON DELETE CASCADE,
 scope jsonb NOT NULL, material_ids uuid[] NOT NULL,
 status text NOT NULL DEFAULT 'queued', report jsonb, error text,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS investigation_sessions (
 session_id text PRIMARY KEY, investigation_id text NOT NULL REFERENCES investigations(id) ON DELETE CASCADE
);
