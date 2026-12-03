-- Legacy drafts have no provable report binding and cannot be newly confirmed.
ALTER TABLE memory_experiences ADD COLUMN IF NOT EXISTS report_hash text;
