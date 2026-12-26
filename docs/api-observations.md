# API profiles and imported observations

LimitScope accepts observations that the operator is authorized to inspect. Passive registration and import store a base URL as text and do not fetch it, perform DNS lookups, or probe the service. Separately, explicitly enabled active inspection can send bounded requests to the registered URL after authorization acknowledgment and destination checks. Profile input accepts only absolute HTTP(S) base URLs and rejects user-info, query strings, and fragments so URL metadata cannot carry common inline credentials. Registration is a syntax check only and performs no network resolution.

## CSV and JSON formats

CSV uses a header row; JSON is an array of objects or `{ "observations": [...] }`. Both formats require a timestamp and an explicit `accepted` boolean/string (`true`, `false`, `accepted`, `rejected`) or an HTTP status covered by the supplied mapping. A supplied status must be a whole HTTP code from 100 through 599, even when `accepted` is explicit; an absent or empty status is allowed with an explicit outcome. The default mapping treats 200, 201, 202, and 204 as accepted and 429 as rejected. Other statuses are ambiguous and rejected unless the user maps them. HTTP status does not prove that rate limiting caused a rejection.

CSV fields may be quoted to contain commas or line breaks, and doubled quotes represent a literal quote. Headers must be unique regardless of case. CSV errors identify the physical source line, including after blank lines or multiline fields. Missing trailing fields are treated as empty values. Both formats accept a leading UTF-8 byte order mark.

Timestamps accept numeric milliseconds within JavaScript's representable Date range (including relative timestamps such as `0`) or ISO 8601 strings with an explicit timezone, for example `2026-04-12T10:20:30Z`. Surrounding whitespace is ignored on timestamps and explicit outcomes. Impossible calendar dates are rejected. Values are sorted chronologically, retaining original file order for equal timestamps, and converted to elapsed milliseconds from the first event. The complete trace must span no more than one day (86,400,000 ms). The resulting trace uses schema version 1, deterministic request IDs, and no ground truth.

Default fields are `timestamp`, `status`, `accepted`, and `requestId`. Requests may map alternate column or key names. Only `ratelimit-limit`, `ratelimit-remaining`, `ratelimit-reset`, `retry-after`, and corresponding `x-ratelimit-*` fields are retained. Finite numeric JSON header values are stored as text. Header values that contain control characters or recognizable credentials are omitted. Request identifiers with those patterns are rejected.

Active inspection omits header values over 128 characters or containing control characters or recognizable credential patterns. It keeps other allowlisted response headers as raw evidence but uses only valid non-negative, safely bounded numbers in extracted limits. `Retry-After` accepts whole seconds or an HTTP date, as specified by [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3). Legacy `RateLimit-Reset` is interpreted as a delay in seconds; `X-RateLimit-Reset` also recognizes plausible Unix seconds or milliseconds. Invalid hints remain visible in the raw header view but do not drive policy pacing or cooldown recommendations.

## Limits and routes

Imports accept at most 256 KiB of UTF-8 content and 2,000 observations. The JSON envelope can use up to 1,544 KiB to allow for escaping and mapping fields. Preview and save return HTTP 413 for oversized envelopes and 422 for oversized decoded files. CSV allows up to 128 columns and 64,000 cells, calculated as the header width times the number of nonblank data rows. For example, a 2,000-row file can have 32 columns. Remove unused columns or split the file if needed.

Inference allows up to 100 candidates and 25,000 candidate-request evaluations. Storage has global caps of 100 profiles and 500 imports, plus per-account quotas of 20 profiles and 100 imports and a per-profile quota of 50 imports. Preview validates and normalizes without storing; the explicit confirmation call persists the import.

Inspection snapshots have a cap of 30 per profile, 100 per account, and 10,000 overall. Saved policies have a cap of 10 per profile, 25 per account, and 1,000 overall. Writes at capacity return `503 STORAGE_CAPACITY_REACHED`. Deleting the owning profile or account removes its associated records.

- `POST /api/v1/api-profiles` — `{name, baseUrl?, notes?, authAck?}`
- `GET /api/v1/api-profiles` — lists the signed-in account's profiles
- `GET /api/v1/api-profiles/:id` — profile, import summaries, and inspection snapshots
- `DELETE /api/v1/api-profiles/:id` — deletes the profile and its imported observations, snapshots, and policies. Returns `200`.
- `POST /api/v1/api-profiles/:id/import-preview` — `{format, content, mapping?, statusMapping?}`; normalized trace and allowlisted fields, no persistence
- `POST /api/v1/api-profiles/:id/imports` — same body; validates and persists the import
- `GET /api/v1/observation-imports/:id` — retrieves a saved import
- `DELETE /api/v1/observation-imports/:id` — deletes a saved import and returns `204` with an empty body
- `POST /api/v1/inference` — existing inference endpoint accepts the normalized trace
- `POST /api/v1/experiments` — existing experiment endpoint accepts the imported trace and candidate search space/inference result

All profile routes require authentication. Cookie-authenticated writes require `X-CSRF-Token`. Missing sessions return `401`. Missing or cross-account records return `404`. Malformed JSON returns `400`, and invalid CSV, JSON mappings, or field values return `422`. Local-only mode binds to loopback. The same origin and request guards apply in hosted mode.
