CREATE TABLE IF NOT EXISTS team_budget_periods (
 period text PRIMARY KEY, account_id text NOT NULL UNIQUE REFERENCES budget_accounts(id),
 created_by uuid NOT NULL REFERENCES team_users(id), created_at timestamptz NOT NULL DEFAULT now()
);
