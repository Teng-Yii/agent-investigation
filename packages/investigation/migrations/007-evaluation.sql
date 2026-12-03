CREATE TABLE IF NOT EXISTS evaluation_experiments (
 id text PRIMARY KEY REFERENCES budget_accounts(id),per_run_units numeric(38,0) NOT NULL CHECK(per_run_units>0),config_hash text NOT NULL,mode text NOT NULL CHECK(mode='test')
);
CREATE TABLE IF NOT EXISTS evaluation_runs (
 run_id text PRIMARY KEY REFERENCES investigations(id) ON DELETE CASCADE,
 experiment_id text NOT NULL REFERENCES evaluation_experiments(id) ON DELETE CASCADE,
 case_id text NOT NULL,arm text NOT NULL,repeat integer NOT NULL,config_hash text NOT NULL,
 source_family text NOT NULL,split text NOT NULL,started_at timestamptz NOT NULL DEFAULT now(),finished_at timestamptz,
 UNIQUE(experiment_id,case_id,arm,repeat)
);
