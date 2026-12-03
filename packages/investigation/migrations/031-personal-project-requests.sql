CREATE UNIQUE INDEX IF NOT EXISTS data_sources_project_id_id ON data_sources(project_id,id);

CREATE TABLE IF NOT EXISTS personal_project_requests (
 actor_id uuid NOT NULL REFERENCES team_users(id),
 request_key uuid NOT NULL,
 request_hash text NOT NULL,
 project_id uuid NOT NULL UNIQUE REFERENCES team_projects(id),
 repository_source_id uuid,
 PRIMARY KEY(actor_id,request_key),
 FOREIGN KEY(project_id,repository_source_id) REFERENCES data_sources(project_id,id)
);
