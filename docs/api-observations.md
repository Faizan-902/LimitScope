# API profiles and imported observations

LimitScope accepts observations that the operator is authorized to inspect. A registered base URL is stored only as text: the application does not fetch it, perform DNS lookups, or probe the service. Profile input accepts only absolute HTTP(S) base URLs and rejects user-info, query strings, and fragments so URL metadata cannot carry common inline credentials. This is a syntax check only and performs no network resolution.

## CSV and JSON formats

CSV uses a header row; JSON is an array of objects or `{ "observations": [...] }`. Both formats require a timestamp and an explicit `accepted` boolean/string (`true`, `false`, `accepted`, `rejected`) or an HTTP status covered by the supplied mapping. The default mapping treats 200, 201, 202, and 204 as accepted and 429 as rejected. Other statuses are ambiguous and rejected unless the user maps them. HTTP status does not prove that rate limiting caused a rejection.

Timestamps accept numeric Unix milliseconds or ISO 8601 strings with an explicit timezone, for example `2026-04-12T10:20:30Z`. Values are sorted chronologically, retaining original file order for equal timestamps, and converted to elapsed milliseconds from the first event. The resulting trace uses schema version 1, deterministic request IDs, and no ground truth.

Default fields are `timestamp`, `status`, `accepted`, and `requestId`; requests may map alternate column/key names. Only `ratelimit-limit`, `ratelimit-remaining`, `ratelimit-reset`, `retry-after`, and corresponding `x-ratelimit-*` fields are retained. Arbitrary headers, authorization, cookies, tokens, keys, and request or response bodies are discarded.

## Limits and routes

Imports are limited to 256 KiB and 2,000 observations, with inference using the established 100-candidate and 25,000 candidate-request evaluation bounds. Storage is capped at 100 profiles and 500 imports. Preview validates and normalizes without storing; the explicit confirmation call persists the import.

- `POST /api/v1/api-profiles` — `{name, baseUrl?, notes?}`
- `GET /api/v1/api-profiles` — lists up to 100 local profiles
- `GET /api/v1/api-profiles/:id` — profile and import summaries
- `POST /api/v1/api-profiles/:id/import-preview` — `{format, content, mapping?, statusMapping?}`; normalized trace and allowlisted fields, no persistence
- `POST /api/v1/api-profiles/:id/imports` — same body; validates and persists the import
- `GET /api/v1/observation-imports/:id` — retrieves a saved import
- `POST /api/v1/inference` — existing inference endpoint accepts the normalized trace
- `POST /api/v1/experiments` — existing experiment endpoint accepts the imported trace and candidate search space/inference result

All routes retain loopback binding, Origin validation, bounded JSON parsing, and request limits. Migration `002_api_observations` adds two tables and does not change migration 001.
