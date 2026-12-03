ALTER TABLE materials ADD COLUMN IF NOT EXISTS withdrawn_at timestamptz;
ALTER TABLE materials ADD COLUMN IF NOT EXISTS withdrawal_reason text;
ALTER TABLE materials ADD COLUMN IF NOT EXISTS withdrawal_cancel_applied boolean NOT NULL DEFAULT false;
ALTER TABLE investigation_sessions ADD COLUMN IF NOT EXISTS material_ids uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE investigation_report_history ADD COLUMN IF NOT EXISTS source_withdrawn boolean NOT NULL DEFAULT false;
ALTER TABLE memory_observations ADD COLUMN IF NOT EXISTS inactive_reason text;
