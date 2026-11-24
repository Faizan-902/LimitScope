-- Old leases cannot be attributed to a live holder; expire them during upgrade.
ALTER TABLE request_budgets ADD COLUMN owner_token UUID;
UPDATE request_budgets SET request_count = 0, updated_at = to_timestamp(0)
WHERE scope_type = 'concurrency_lease';

CREATE INDEX IF NOT EXISTS request_budgets_scope_type_window_start_idx ON request_budgets (scope_type, window_start);

