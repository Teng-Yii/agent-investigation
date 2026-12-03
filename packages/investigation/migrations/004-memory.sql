ALTER TABLE investigation_sessions ADD COLUMN IF NOT EXISTS scope_snapshot jsonb;
CREATE TABLE IF NOT EXISTS memory_experiences (
 id uuid PRIMARY KEY, investigation_id text NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
 report_revision integer NOT NULL, revision integer NOT NULL DEFAULT 1,
 status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','confirmed','retracted')),
 scope jsonb NOT NULL, summary text NOT NULL, outcome text, evidence jsonb NOT NULL,
 actor text, reason text, confirmed_at timestamptz, UNIQUE(investigation_id,report_revision)
);
CREATE TABLE IF NOT EXISTS memory_revisions (
 experience_id uuid NOT NULL REFERENCES memory_experiences(id) ON DELETE CASCADE,
 revision integer NOT NULL, snapshot jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(experience_id,revision)
);
CREATE TABLE IF NOT EXISTS memory_pending (
 experience_id uuid PRIMARY KEY REFERENCES memory_experiences(id) ON DELETE CASCADE,
 requested_revision integer NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS memory_index (
 experience_id uuid PRIMARY KEY REFERENCES memory_experiences(id) ON DELETE CASCADE,
 revision integer NOT NULL, searchable text NOT NULL, payload jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_observations (
 id uuid PRIMARY KEY, investigation_id text NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
 session_id text NOT NULL, source_event text NOT NULL UNIQUE, source_hash text NOT NULL,
 scope_revision integer NOT NULL, kind text NOT NULL, summary text NOT NULL,
 evidence jsonb NOT NULL DEFAULT '[]', state text NOT NULL DEFAULT 'unverified',
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS memory_jobs (
 investigation_id text NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
 scope_revision integer NOT NULL, status text NOT NULL DEFAULT 'queued', error text,
 PRIMARY KEY(investigation_id,scope_revision)
);
