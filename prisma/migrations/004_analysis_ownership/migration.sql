-- Existing anonymous records have no trustworthy owner. Retain them for operator
-- review, but new writes must have an owner and API queries never expose them.
ALTER TABLE simulation_runs ADD COLUMN user_id UUID REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE inference_runs ADD COLUMN user_id UUID REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE experiment_results ADD COLUMN user_id UUID REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE benchmark_summaries ADD COLUMN user_id UUID REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE simulation_runs ADD CONSTRAINT simulation_runs_owner_required CHECK (user_id IS NOT NULL) NOT VALID;
ALTER TABLE inference_runs ADD CONSTRAINT inference_runs_owner_required CHECK (user_id IS NOT NULL) NOT VALID;
ALTER TABLE experiment_results ADD CONSTRAINT experiment_results_owner_required CHECK (user_id IS NOT NULL) NOT VALID;
ALTER TABLE benchmark_summaries ADD CONSTRAINT benchmark_summaries_owner_required CHECK (user_id IS NOT NULL) NOT VALID;

CREATE INDEX simulation_runs_user_id_created_at_idx ON simulation_runs (user_id, created_at DESC);
CREATE INDEX inference_runs_user_id_created_at_idx ON inference_runs (user_id, created_at DESC);
CREATE INDEX experiment_results_user_id_created_at_idx ON experiment_results (user_id, created_at DESC);
CREATE INDEX benchmark_summaries_user_id_created_at_idx ON benchmark_summaries (user_id, created_at DESC);
