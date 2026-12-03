CREATE TABLE IF NOT EXISTS team_users (
 id uuid PRIMARY KEY, username text NOT NULL UNIQUE, display_name text NOT NULL,
 password_hash text NOT NULL, is_admin boolean NOT NULL DEFAULT false,
 disabled boolean NOT NULL DEFAULT false, failed_logins integer NOT NULL DEFAULT 0,
 locked_until timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS team_sessions (
 token_hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES team_users(id), expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS team_projects (id uuid PRIMARY KEY, name text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS team_members (
 project_id uuid REFERENCES team_projects(id), user_id uuid REFERENCES team_users(id),
 role text NOT NULL CHECK(role IN ('admin','member','viewer')), PRIMARY KEY(project_id,user_id)
);
CREATE TABLE IF NOT EXISTS incidents (
 id uuid PRIMARY KEY, number bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
 project_id uuid NOT NULL REFERENCES team_projects(id), title text NOT NULL, impact text NOT NULL,
 service text NOT NULL, environment text NOT NULL, version text NOT NULL, severity text NOT NULL CHECK(severity IN ('P1','P2','P3')),
 owner_id uuid NOT NULL REFERENCES team_users(id), created_by uuid NOT NULL REFERENCES team_users(id),
 status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','verifying','resolved','closed')),
 revision integer NOT NULL DEFAULT 1, occurred_at timestamptz NOT NULL, resolved_at timestamptz, closed_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS incidents_project_status ON incidents(project_id,status,updated_at DESC);
CREATE TABLE IF NOT EXISTS incident_actions (
 id uuid PRIMARY KEY, incident_id uuid NOT NULL REFERENCES incidents(id), kind text NOT NULL CHECK(kind IN ('mitigation','improvement')),
 title text NOT NULL, owner_id uuid NOT NULL REFERENCES team_users(id), due_at timestamptz,
 status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','done')), result text, evidence text,
 created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz
);
CREATE TABLE IF NOT EXISTS incident_retrospectives (
 id uuid PRIMARY KEY, incident_id uuid NOT NULL REFERENCES incidents(id), revision integer NOT NULL,
 summary text NOT NULL, cause_status text NOT NULL CHECK(cause_status IN ('supported','unknown','rejected')),
 cause text NOT NULL, lessons text NOT NULL, confirmed_by uuid NOT NULL REFERENCES team_users(id),
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(incident_id,revision)
);
CREATE TABLE IF NOT EXISTS incident_activity (
 seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, incident_id uuid NOT NULL REFERENCES incidents(id),
 actor_id uuid NOT NULL REFERENCES team_users(id), kind text NOT NULL, detail jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS incident_materials (
 incident_id uuid NOT NULL REFERENCES incidents(id), material_id uuid NOT NULL REFERENCES materials(id),
 uploaded_by uuid NOT NULL REFERENCES team_users(id), source text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(incident_id,material_id)
);
CREATE TABLE IF NOT EXISTS incident_investigations (
 investigation_id text PRIMARY KEY REFERENCES investigations(id), incident_id uuid NOT NULL REFERENCES incidents(id),
 created_by uuid NOT NULL REFERENCES team_users(id), request_key uuid NOT NULL, request_hash text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(incident_id,request_key)
);
CREATE TABLE IF NOT EXISTS incident_knowledge (
 id uuid PRIMARY KEY, incident_id uuid NOT NULL REFERENCES incidents(id), retrospective_id uuid NOT NULL REFERENCES incident_retrospectives(id),
 revision integer NOT NULL DEFAULT 1, status text NOT NULL CHECK(status IN ('confirmed','retracted')),
 outcome text NOT NULL, confirmed_by uuid NOT NULL REFERENCES team_users(id),
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(retrospective_id)
);
CREATE TABLE IF NOT EXISTS incident_knowledge_history (
 knowledge_id uuid NOT NULL REFERENCES incident_knowledge(id), revision integer NOT NULL,
 snapshot jsonb NOT NULL, actor_id uuid NOT NULL REFERENCES team_users(id), created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(knowledge_id,revision)
);
