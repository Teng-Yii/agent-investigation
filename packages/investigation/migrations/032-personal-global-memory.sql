CREATE TABLE IF NOT EXISTS personal_global_memory (
 id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES team_users(id),
 revision integer NOT NULL DEFAULT 1, title text NOT NULL, content text NOT NULL, enabled boolean NOT NULL,
 source_experience_id uuid REFERENCES memory_experiences(id), source_revision integer,
 updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK ((source_experience_id IS NULL) = (source_revision IS NULL))
);
CREATE INDEX IF NOT EXISTS personal_global_memory_owner ON personal_global_memory(owner_id,updated_at DESC);
CREATE TABLE IF NOT EXISTS personal_memory_runs (
 investigation_id text NOT NULL REFERENCES investigations(id) ON DELETE CASCADE, scope_revision integer NOT NULL,
 actor_id uuid NOT NULL REFERENCES team_users(id), PRIMARY KEY (investigation_id,scope_revision)
);
CREATE TABLE IF NOT EXISTS global_memory_consumptions (
 session_id text NOT NULL REFERENCES investigation_sessions(session_id) ON DELETE CASCADE,
 memory_id uuid NOT NULL REFERENCES personal_global_memory(id), revision integer NOT NULL,
 PRIMARY KEY(session_id,memory_id,revision)
);
