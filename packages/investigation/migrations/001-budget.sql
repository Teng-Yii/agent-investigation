CREATE TABLE IF NOT EXISTS budget_accounts (
 id text PRIMARY KEY, currency text NOT NULL, unit_scale integer NOT NULL CHECK(unit_scale BETWEEN 0 AND 12),
 limit_units numeric(38,0) NOT NULL CHECK(limit_units>=0), closing_units numeric(38,0) NOT NULL DEFAULT 0 CHECK(closing_units>=0 AND closing_units<=limit_units),
 parent_id text REFERENCES budget_accounts(id), frozen boolean NOT NULL DEFAULT false, CHECK(parent_id IS NULL OR parent_id<>id)
);
CREATE TABLE IF NOT EXISTS budget_attempts (
 id text PRIMARY KEY, account_id text NOT NULL REFERENCES budget_accounts(id), kind text NOT NULL CHECK(kind IN ('investigation','judge','memory','compression')),
 maximum_units numeric(38,0) NOT NULL CHECK(maximum_units>=0), actual_units numeric(38,0) CHECK(actual_units>=0),
 status text NOT NULL CHECK(status IN ('reserved','unknown','settled','released')), dispatched_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS budget_attempt_account ON budget_attempts(account_id);
CREATE TABLE IF NOT EXISTS budget_events (
 seq bigserial PRIMARY KEY, attempt_id text NOT NULL REFERENCES budget_attempts(id), kind text NOT NULL, units numeric(38,0), created_at timestamptz NOT NULL DEFAULT now()
);
