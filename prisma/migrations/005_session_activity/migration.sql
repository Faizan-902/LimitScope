-- Existing sessions retain the old conservative idle boundary; migration does
-- not give previously inactive sessions a fresh 24-hour lifetime.
ALTER TABLE sessions ADD COLUMN last_activity_at TIMESTAMPTZ NOT NULL DEFAULT now();
UPDATE sessions SET last_activity_at = created_at;
