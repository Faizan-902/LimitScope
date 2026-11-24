# API profiles and imported observations

LimitScope accepts observations that the operator is authorized to inspect. Passive registration and import store a base URL as text and do not fetch it, perform DNS lookups, or probe the service. Separately, explicitly enabled active inspection can send bounded requests to the registered URL after authorization acknowledgment and destination checks. Profile input accepts only absolute HTTP(S) base URLs and rejects user-info, query strings, and fragments so URL metadata cannot carry common inline credentials. Registration is a syntax check only and performs no network resolution.

## CSV and JSON formats

CSV uses a header row; JSON is an array of objects or `{ "observations": [...] }`. Both formats require a timestamp and an explicit `accepted` boolean/string (`true`, `false`, `accepted`, `rejected`) or an HTTP status covered by the supplied mapping. A supplied status must be a whole HTTP code from 100 through 599, even when `accepted` is explicit; an absent or empty status is allowed with an explicit outcome. The default mapping treats 200, 201, 202, and 204 as accepted and 429 as rejected. Other statuses are ambiguous and rejected unless the user maps them. HTTP status does not prove that rate limiting caused a rejection.

CSV fields may be quoted to contain commas or line breaks, and doubled quotes represent a literal quote. A quote inside an unquoted field, text after a closing quote, or a row with more fields than headers is rejected. Missing trailing fields are treated as empty values.

Timestamps accept numeric milliseconds within JavaScript's representable Date range (including relative timestamps such as `0`) or ISO 8601 strings with an explicit timezone, for example `2026-04-12T10:20:30Z`. Values are sorted chronologically, retaining original file order for equal timestamps, and converted to elapsed milliseconds from the first event. The complete trace must span no more than one day (86,400,000 ms). The resulting trace uses schema version 1, deterministic request IDs, and no ground truth.

Default fields are `timestamp`, `status`, `accepted`, and `requestId`; requests may map alternate column/key names. Only `ratelimit-limit`, `ratelimit-remaining`, `ratelimit-reset`, `retry-after`, and corresponding `x-ratelimit-*` fields are retained. Arbitrary headers, authorization, cookies, tokens, keys, and request or response bodies are discarded.

Active inspection keeps allowlisted response headers as raw evidence but uses only valid non-negative, safely bounded numbers in extracted limits. `Retry-After` accepts whole seconds or an HTTP date, as specified by [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3). Legacy `RateLimit-Reset` is interpreted as a delay in seconds; `X-RateLimit-Reset` also recognizes plausible Unix seconds or milliseconds. Invalid hints remain visible in the raw header view but do not drive policy pacing or cooldown recommendations.

## Limits and routes

Imports are limited to 256 KiB and 2,000 observations, with inference using the established 100-candidate and 25,000 candidate-request evaluation bounds. Storage has global caps of 100 profiles and 500 imports, plus per-account quotas of 20 profiles and 100 imports and a per-profile quota of 50 imports. Preview validates and normalizes without storing; the explicit confirmation call persists the import.

- `POST /api/v1/api-profiles` — `{name, baseUrl?, notes?}`
- `GET /api/v1/api-profiles` — lists the signed-in account's profiles
- `GET /api/v1/api-profiles/:id` — profile and import summaries
- `POST /api/v1/api-profiles/:id/import-preview` — `{format, content, mapping?, statusMapping?}`; normalized trace and allowlisted fields, no persistence
- `POST /api/v1/api-profiles/:id/imports` — same body; validates and persists the import
- `GET /api/v1/observation-imports/:id` — retrieves a saved import
- `POST /api/v1/inference` — existing inference endpoint accepts the normalized trace
- `POST /api/v1/experiments` — existing experiment endpoint accepts the imported trace and candidate search space/inference result

All routes retain loopback binding, Origin validation, bounded JSON parsing, and request limits. Migration `002_api_observations` adds two tables and does not change migration 001.
