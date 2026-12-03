-- Nullable snapshots preserve old records as unknown; no inferred history backfill.
ALTER TABLE incident_retrospectives ADD COLUMN IF NOT EXISTS scope_snapshot jsonb;
ALTER TABLE incident_retrospectives ADD COLUMN IF NOT EXISTS investigation_id text REFERENCES investigations(id);
ALTER TABLE incident_retrospectives ADD COLUMN IF NOT EXISTS investigation_snapshot jsonb;
