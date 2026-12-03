CREATE TABLE IF NOT EXISTS memory_consumptions (
 session_id text NOT NULL REFERENCES investigation_sessions(session_id) ON DELETE CASCADE,
 experience_id uuid NOT NULL REFERENCES memory_experiences(id),revision integer NOT NULL,
 PRIMARY KEY(session_id,experience_id,revision)
);
