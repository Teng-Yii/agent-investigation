CREATE TABLE IF NOT EXISTS personal_workspaces (
 user_id uuid PRIMARY KEY REFERENCES team_users(id),
 project_id uuid NOT NULL REFERENCES team_projects(id)
);
CREATE TABLE IF NOT EXISTS personal_draft_requests (
 actor_id uuid NOT NULL REFERENCES team_users(id), request_key uuid NOT NULL,
 request_hash text NOT NULL, question text NOT NULL,
 incident_id uuid NOT NULL UNIQUE REFERENCES incidents(id),
 PRIMARY KEY(actor_id,request_key)
);
ALTER TABLE workbench_settings ADD COLUMN IF NOT EXISTS memory_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE workbench_settings ADD COLUMN IF NOT EXISTS cooperation_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE workbench_settings ADD COLUMN IF NOT EXISTS personal_entry boolean NOT NULL DEFAULT false;
ALTER TABLE workbench_settings ADD COLUMN IF NOT EXISTS model_mode text CHECK(model_mode IN ('manual','demo','real'));
ALTER TABLE team_budget_periods ADD COLUMN IF NOT EXISTS synthetic boolean NOT NULL DEFAULT false;
