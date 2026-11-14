CREATE TABLE api_profiles (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  base_url TEXT CHECK (base_url IS NULL OR char_length(base_url) <= 2048),
  notes TEXT CHECK (notes IS NULL OR char_length(notes) <= 2000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX api_profiles_created_at_idx ON api_profiles (created_at DESC);

CREATE TABLE api_observation_imports (
  id UUID PRIMARY KEY,
  profile_id UUID NOT NULL REFERENCES api_profiles(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  source_format TEXT NOT NULL CHECK (source_format IN ('csv', 'json')),
  trace JSONB NOT NULL CHECK (jsonb_typeof(trace) = 'object'),
  records JSONB NOT NULL CHECK (jsonb_typeof(records) = 'array'),
  observation_count INTEGER NOT NULL CHECK (observation_count BETWEEN 1 AND 2000)
);
CREATE INDEX api_observation_imports_profile_created_idx ON api_observation_imports (profile_id, created_at DESC);
