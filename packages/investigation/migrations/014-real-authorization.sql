ALTER TABLE budget_accounts ADD COLUMN IF NOT EXISTS max_calls integer CHECK(max_calls>0);
ALTER TABLE budget_accounts ADD COLUMN IF NOT EXISTS authorization_expires_at timestamptz;
ALTER TABLE evaluation_experiments DROP CONSTRAINT IF EXISTS evaluation_experiments_mode_check;
ALTER TABLE evaluation_experiments ADD CONSTRAINT evaluation_experiments_mode_check CHECK(mode IN ('test','real'));
