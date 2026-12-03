CREATE TABLE IF NOT EXISTS personal_basis (
 id uuid PRIMARY KEY,
 project_id uuid NOT NULL REFERENCES team_projects(id),
 environment text NOT NULL,
 revision integer NOT NULL CHECK(revision > 0)
);
CREATE INDEX IF NOT EXISTS personal_basis_scope ON personal_basis(project_id,environment);

CREATE TABLE IF NOT EXISTS personal_basis_versions (
 basis_id uuid NOT NULL REFERENCES personal_basis(id),
 revision integer NOT NULL CHECK(revision > 0),
 name text NOT NULL,
 content text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('context','procedure')),
 enabled boolean NOT NULL,
 saved_by uuid NOT NULL REFERENCES team_users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(basis_id,revision)
);

CREATE TABLE IF NOT EXISTS incident_basis_snapshots (
 incident_id uuid NOT NULL,
 basis_id uuid NOT NULL,
 basis_revision integer NOT NULL,
 material_id uuid NOT NULL UNIQUE,
 PRIMARY KEY(incident_id,basis_id,basis_revision),
 FOREIGN KEY(basis_id,basis_revision) REFERENCES personal_basis_versions(basis_id,revision),
 FOREIGN KEY(incident_id,material_id) REFERENCES incident_materials(incident_id,material_id)
);
