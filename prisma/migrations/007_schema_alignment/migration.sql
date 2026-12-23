BEGIN;

-- A surviving profile provides a deterministic owner for historical children.
-- Preserve explicit owners and records with no known owner for operator review.
UPDATE inspection_snapshots AS snapshot
SET user_id = profile.user_id
FROM api_profiles AS profile
WHERE snapshot.profile_id = profile.id AND snapshot.user_id IS NULL AND profile.user_id IS NOT NULL;

UPDATE client_policies AS policy
SET user_id = profile.user_id
FROM api_profiles AS profile
WHERE policy.profile_id = profile.id AND policy.user_id IS NULL AND profile.user_id IS NOT NULL;

ALTER TABLE api_profiles
  DROP CONSTRAINT IF EXISTS fk_api_profiles_user,
  ADD CONSTRAINT fk_api_profiles_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE inspection_snapshots
  DROP CONSTRAINT inspection_snapshots_user_id_fkey,
  ADD CONSTRAINT inspection_snapshots_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE client_policies
  DROP CONSTRAINT client_policies_user_id_fkey,
  ADD CONSTRAINT client_policies_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;

DROP INDEX users_email_idx;
CREATE INDEX sessions_revoked_at_idx ON sessions (revoked_at);
CREATE INDEX verification_tokens_expires_at_idx ON verification_tokens (expires_at);
CREATE INDEX password_reset_tokens_expires_at_idx ON password_reset_tokens (expires_at);
CREATE INDEX request_budgets_window_start_idx ON request_budgets (window_start);
CREATE INDEX client_policies_user_id_created_at_idx ON client_policies (user_id, created_at DESC);
CREATE INDEX audit_events_created_at_idx ON audit_events (created_at);

COMMIT;
