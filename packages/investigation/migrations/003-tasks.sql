ALTER TABLE materials ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'log' CHECK(kind IN ('log','code','document'));
CREATE TABLE IF NOT EXISTS tasks (
 id uuid PRIMARY KEY, investigation_id text NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
 role text NOT NULL CHECK(role IN ('code','log','history')), scope_revision integer NOT NULL,
 depends_on uuid[] NOT NULL DEFAULT '{}', scope_dependencies text[] NOT NULL,
 request_key text, status text NOT NULL DEFAULT 'queued',
 lease_id uuid, lease_owner text, lease_expires timestamptz, attempt_id uuid,
 UNIQUE(investigation_id,request_key)
);
CREATE TABLE IF NOT EXISTS task_artifacts (
 task_id uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, attempt_id uuid NOT NULL,
 scope_revision integer NOT NULL, original_scope_revision integer NOT NULL,
 valid boolean NOT NULL DEFAULT true, payload jsonb NOT NULL, PRIMARY KEY(task_id,attempt_id)
);
CREATE TABLE IF NOT EXISTS investigation_outbox (
 id uuid PRIMARY KEY, seq bigserial UNIQUE, investigation_id text NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
 kind text NOT NULL, priority integer NOT NULL DEFAULT 10, payload jsonb NOT NULL,
 processed_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS outbox_receipts (
 event_id uuid NOT NULL REFERENCES investigation_outbox(id) ON DELETE CASCADE, consumer text NOT NULL,
 PRIMARY KEY(event_id,consumer)
);
ALTER TABLE investigation_sessions ADD COLUMN IF NOT EXISTS task_id uuid REFERENCES tasks(id) ON DELETE SET NULL;
