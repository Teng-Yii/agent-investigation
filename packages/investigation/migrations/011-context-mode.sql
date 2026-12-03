ALTER TABLE workbench_settings ADD COLUMN IF NOT EXISTS context_mode text NOT NULL DEFAULT 'native' CHECK(context_mode IN ('native','billion'));
