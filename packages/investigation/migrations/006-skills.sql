CREATE TABLE IF NOT EXISTS skill_versions (
 id uuid PRIMARY KEY,name text NOT NULL,hash text UNIQUE NOT NULL,description text NOT NULL,version text NOT NULL,
 required_tools jsonb NOT NULL,files jsonb NOT NULL,enabled boolean NOT NULL DEFAULT false,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS investigation_skills (
 investigation_id text PRIMARY KEY REFERENCES investigations(id) ON DELETE CASCADE,
 skill_id uuid NOT NULL REFERENCES skill_versions(id),hash text NOT NULL
);
