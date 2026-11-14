CREATE TABLE simulation_runs (
  id UUID PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  model TEXT NOT NULL CHECK (model IN ('fixed-window', 'sliding-log', 'sliding-counter', 'token-bucket', 'leaky-bucket')),
  parameters JSONB NOT NULL CHECK (jsonb_typeof(parameters) = 'object'),
  trace JSONB NOT NULL CHECK (jsonb_typeof(trace) = 'object'),
  CHECK (COALESCE(jsonb_typeof(trace->'observations') = 'array', false))
);
CREATE INDEX simulation_runs_created_at_idx ON simulation_runs (created_at DESC);
CREATE INDEX simulation_runs_model_created_at_idx ON simulation_runs (model, created_at DESC);

CREATE TABLE inference_runs (
  id UUID PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  trace_hash CHAR(64) NOT NULL CHECK (trace_hash ~ '^[0-9a-f]{64}$'),
  candidate_count INTEGER NOT NULL CHECK (candidate_count BETWEEN 1 AND 500),
  evaluation_count INTEGER NOT NULL CHECK (evaluation_count BETWEEN 1 AND 100000),
  result JSONB NOT NULL CHECK (jsonb_typeof(result) = 'object')
);
CREATE INDEX inference_runs_created_at_idx ON inference_runs (created_at DESC);

CREATE TABLE experiment_results (
  id UUID PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  trace_hash CHAR(64) NOT NULL CHECK (trace_hash ~ '^[0-9a-f]{64}$'),
  candidate_count INTEGER NOT NULL CHECK (candidate_count BETWEEN 1 AND 50),
  evaluation_count INTEGER NOT NULL CHECK (evaluation_count BETWEEN 1 AND 100000),
  result JSONB NOT NULL CHECK (jsonb_typeof(result) = 'object')
);
CREATE INDEX experiment_results_created_at_idx ON experiment_results (created_at DESC);

CREATE TABLE benchmark_summaries (
  id UUID PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  seed BIGINT NOT NULL CHECK (seed BETWEEN 0 AND 4294967295),
  trial_count INTEGER NOT NULL CHECK (trial_count BETWEEN 1 AND 100),
  summary JSONB NOT NULL CHECK (jsonb_typeof(summary) = 'object')
);
CREATE INDEX benchmark_summaries_created_at_idx ON benchmark_summaries (created_at DESC, id DESC);
