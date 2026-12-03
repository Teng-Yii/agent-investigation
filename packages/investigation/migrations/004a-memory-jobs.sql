ALTER TABLE memory_observations ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT false;
ALTER TABLE memory_jobs ADD COLUMN IF NOT EXISTS requested_seq bigint NOT NULL DEFAULT 1;
ALTER TABLE memory_jobs ADD COLUMN IF NOT EXISTS processed_seq bigint NOT NULL DEFAULT 0;
ALTER TABLE memory_jobs ADD COLUMN IF NOT EXISTS lease_id uuid;
ALTER TABLE memory_jobs ADD COLUMN IF NOT EXISTS lease_expires timestamptz;
ALTER TABLE memory_pending ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
ALTER TABLE memory_pending ADD COLUMN IF NOT EXISTS last_error text;
ALTER TABLE memory_pending ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz NOT NULL DEFAULT now();
