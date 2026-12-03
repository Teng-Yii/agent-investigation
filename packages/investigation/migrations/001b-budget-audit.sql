ALTER TABLE budget_attempts ADD COLUMN IF NOT EXISTS quote jsonb;
ALTER TABLE budget_attempts ADD COLUMN IF NOT EXISTS usage jsonb;
