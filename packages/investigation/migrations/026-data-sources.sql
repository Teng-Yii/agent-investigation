CREATE TABLE IF NOT EXISTS data_sources (
 id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES team_projects(id),
 name text NOT NULL, environment text NOT NULL, config jsonb NOT NULL,
 revision integer NOT NULL DEFAULT 1, enabled boolean NOT NULL DEFAULT false,
 created_by uuid NOT NULL REFERENCES team_users(id), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS investigation_sources (
 investigation_id text NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
 source_id uuid NOT NULL REFERENCES data_sources(id), source_revision integer NOT NULL,
 PRIMARY KEY(investigation_id,source_id)
);
CREATE TABLE IF NOT EXISTS source_collections (
 id uuid PRIMARY KEY, source_id uuid NOT NULL REFERENCES data_sources(id), source_revision integer NOT NULL,
 request_key uuid NOT NULL, request_hash text NOT NULL,
 incident_id uuid REFERENCES incidents(id), investigation_id text REFERENCES investigations(id),
 run_id uuid, scope_revision integer, actor_id uuid NOT NULL REFERENCES team_users(id),
 operation text NOT NULL CHECK(operation IN ('check','collect')),
 status text NOT NULL CHECK(status IN ('pending','completed','failed','cancelled')),
 request jsonb NOT NULL, metadata jsonb, material_id uuid REFERENCES materials(id), error_code text,
 started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
 UNIQUE(source_id,request_key)
);
CREATE INDEX IF NOT EXISTS source_collections_run ON source_collections(investigation_id,run_id,status);
CREATE INDEX IF NOT EXISTS source_collections_incident ON source_collections(incident_id,started_at);
CREATE INDEX IF NOT EXISTS data_sources_project ON data_sources(project_id,environment);
