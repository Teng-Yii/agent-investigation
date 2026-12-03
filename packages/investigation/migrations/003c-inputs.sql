ALTER TABLE investigations ADD COLUMN IF NOT EXISTS question text NOT NULL DEFAULT '排查这些材料中的研发故障';
ALTER TABLE investigation_outbox ADD COLUMN IF NOT EXISTS error text;
CREATE TABLE IF NOT EXISTS investigation_notes (
 event_id uuid PRIMARY KEY REFERENCES investigation_outbox(id) ON DELETE CASCADE,
 investigation_id text NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
 scope_revision integer NOT NULL, text text NOT NULL, seq bigserial UNIQUE
);
