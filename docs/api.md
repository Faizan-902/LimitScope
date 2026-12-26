# Version 1 API

The API runs at `/api/v1` and accepts JSON request bodies. Analysis and profile routes require authentication. For a cookie-authenticated write, send the CSRF value from `GET /auth/me` in the `X-CSRF-Token` header. Authenticated users can access only their own analysis and profile records. Creates return a UUID and a UTC creation timestamp. A failed database write returns an error.

## Limits

| Input | API bound |
| --- | ---: |
| Default JSON request body | 256 KiB |
| Authenticated import preview and save | 256 KiB UTF-8 file, 1,544 KiB serialized JSON |
| CSV dimensions | 128 columns, 2,000 records, 64,000 cells including missing trailing fields |
| Readiness across all aliases | 30 per minute per client IP per process |
| Generated simulation | 2,000 requests; duration at most the simulation limit (one day) |
| Inference | 2,000 observations, 100 candidates, 25,000 candidate-request evaluations |
| Experiment selection | 20 candidates, 20 schedules, 10 requests per schedule, 20,000 candidate-request evaluations |
| Benchmark history page | 1–100 records, default 20 |
| General API requests per client IP | 120 per minute |
| Expensive POST operations per client IP | 8 per minute |
| Concurrent expensive operations per process | 2 |
| Persisted simulations, inference results, experiments | 1,000 rows per table |
| Persisted benchmark summaries | 250 rows |
| Per account: simulations, inference results, experiments | 100 rows per table |
| Per account: benchmark summaries | 25 rows |
| Global accounts, profiles, and imports | 5,000 accounts, 100 profiles, 500 imports |
| Global inspection snapshots and client policies | 10,000 snapshots, 1,000 policies |
| Per account: profiles, imports, snapshots, and policies | 20 profiles, 100 imports, 100 snapshots, 25 policies |
| Per profile: imports, snapshots, and policies | 50 imports, 30 snapshots, 10 policies |

The shared storage caps are defined by `STORAGE_LIMITS` in `src/db/repositories.js`. The expensive guard covers simulation, inference, experiment and benchmark creation, plus profile import preview, import creation, policy generation, and policy simulation.

Invalid or excessive requests are rejected before invoking the expensive domain operation; inputs are never silently truncated. Simulation uses the Phase 2 trace schema and accepts its documented workload and optional noise fields. Model parameter keys are exact: fixed-window/sliding-log/sliding-counter use `{ "limit": 2, "windowMs": 100 }`; token-bucket uses `{ "capacity": 2, "refillRatePerSecond": 7 }`; leaky-bucket uses `{ "maxQueueSize": 2, "leakRatePerSecond": 7 }`.

Owners can reclaim capacity by deleting their records using `DELETE /simulations/:id`, `/inference/:id`, `/experiments/:id`, or `/benchmarks/:id`. These return `204` on deletion and `404` for missing or other users' records. Cookie-authenticated deletion requires CSRF protection. Retention is user-controlled; records are not automatically expired.

## Routes

### `GET /health`

`/health`, `/api/health`, and `/api/v1/health` return `{ "status": "ok" }` when the application is running, even during a database outage. Probes run before the database-backed request limiter.

### `GET /ready`

Returns `{ "status": "ready" }` only when PostgreSQL responds and all required
Prisma migrations (`001_create_run_records`, `002_api_observations`,
`003_auth_and_platform`, `004_analysis_ownership`, `005_session_activity`, `006_lease_ownership`, `007_schema_alignment`) are finished and not rolled back. Otherwise it returns a
sanitized HTTP 503. `/ready` and `/api/ready` return `{ "status": "unavailable" }`, while `/api/v1/ready` returns the `DATABASE_UNAVAILABLE` error object. Standalone startup runs the same database check before opening the listener.

### `POST /simulations`

Example request:

```json
{
  "model": "fixed-window",
  "parameters": { "limit": 2, "windowMs": 100 },
  "requestCount": 4,
  "durationMs": 200,
  "seed": 42,
  "workload": { "type": "sequential", "interArrivalMs": 50 }
}
```

Response `201` contains `id`, `createdAt`, public `configuration` (`model` and `parameters`), and the observable generated trace (`schemaVersion`, `metadata`, and `observations`). It does not expose the separate ground-truth API result. Retrieve it later with `GET /simulations/{id}`.

### `POST /inference`

Example request:

```json
{
  "trace": {
    "schemaVersion": 1,
    "metadata": {
      "requestCount": 3,
      "durationMs": 0,
      "seed": null,
      "workload": { "type": "burst" },
      "noise": { "enabled": false, "rate": 0, "seed": null, "alteredObservations": 0 }
    },
    "observations": [
      { "requestId": "request-000001", "timestampMs": 0, "accepted": true },
      { "requestId": "request-000002", "timestampMs": 0, "accepted": false },
      { "requestId": "request-000003", "timestampMs": 0, "accepted": false }
    ]
  },
  "searchSpace": { "fixed-window": { "limit": [1, 2], "windowMs": [100] } }
}
```

The request trace must follow the trace validator's exact schema. `searchSpace` is a finite grid keyed by supported model, with every valid parameter name mapped to a non-empty numeric array. The API calls `inferTrace` and persists only the trace SHA-256 fingerprint, counts, and inference result; it does not store a second copy of the supplied trace. The response includes a stable run ID, trace hash, and full bounded result (candidate ranking, scores, predictions, and ambiguity evidence). The result is based only on observed decisions and the supplied grid. Retrieve it with `GET /inference/{id}`.

### `POST /experiments`

Provide `trace` and exactly one of `searchSpace` or `inferenceResult`; `options` is optional and restricted to the experiment selector's supported controls. For example:

```json
{
  "trace": { "schemaVersion": 1, "metadata": { "requestCount": 1, "durationMs": 0, "seed": null, "workload": { "type": "burst" }, "noise": { "enabled": false, "rate": 0, "seed": null, "alteredObservations": 0 } }, "observations": [{ "requestId": "request-000001", "timestampMs": 0, "accepted": true }] },
  "searchSpace": { "fixed-window": { "limit": [1, 2], "windowMs": [100] } },
  "options": { "requestsPerSchedule": 3 }
}
```

The response `201` contains an ID, trace fingerprint, and the bounded selector result, including schedules, predictions, and explanation. Persisted data stores the fingerprint and result, not a duplicate trace. Retrieve it with `GET /experiments/{id}`.

### `POST /benchmarks`, `GET /benchmarks`, `GET /benchmarks/{id}`

`POST /benchmarks` accepts no body or `{}` only. It calls the repository's fixed `runBenchmarks()` configuration, stores the summary and seed, and returns the bounded benchmark result and record ID. It cannot accept custom scripts, candidate grids, or workload parameters. The stored summary is available in a history page (`GET /benchmarks?limit=20`, limit 1–100) or by ID.

### Phase 8 Authentication Endpoints (`/api/v1/auth/*`)

- `POST /auth/signup`: Registers a new user with normalized email, an Argon2id password hash, and a verification token. A duplicate verified account returns `409`. Retrying signup with the same password for an unverified account reissues verification and returns `200 { recovery: true }`, so an interrupted signup is recoverable. If email delivery fails, the account remains and the response is `503 EMAIL_DELIVERY_FAILED`; the user can sign in and request another verification email, or retry signup.
- `POST /auth/signin`: Authenticates credentials with Argon2id, rotates the session, sets an HttpOnly SameSite cookie, and returns `{ user, csrfToken }`.
- `POST /auth/signout`: Invalidates the active session in the database and clears the session cookie.
- `GET /auth/me`: Returns `200` with `{ authenticated: false, user: null }` for guests. Signed-in sessions receive `authenticated: true`, the user identity and verification state, and `csrfToken`.
- `POST /auth/verify-email`: Validates a single-use token hash and marks the email verified.
- `POST /auth/resend-verification`: Issues a new expiring verification token for an unverified account. The response is generic even if delivery fails.
- `POST /auth/forgot-password`: Generates an expiring reset token for a registered account. The response is generic `200` for known and unknown addresses, including delivery failure, to avoid account enumeration.
- `POST /auth/reset-password`: Consumes the reset token, updates the password, and revokes all active sessions.
- `GET /auth/google/url`: Returns the Google authorization URL. State and nonce are always generated server-side and bound to the browser with `HttpOnly` cookies. Optional `returnTo` must be an exact allowed origin.
- `GET /auth/google/callback`: Google's redirect target. Every branch (success, provider error/cancellation, missing code) requires the state cookie issued to this browser; a missing or mismatched state is reported as an expired session. On success it exchanges the code, validates the ID token (signature, issuer, audience, expiry, verified email), links or creates the account, starts a session, and redirects the browser back to the frontend. Failures redirect with a safe `authError` message and clear the one-time OAuth cookies.
- `GET /auth/google/status`: Returns `{ configured, redirectUri }`. `configured` is `false` whenever `GOOGLE_CLIENT_ID` or `GOOGLE_CLIENT_SECRET` is empty; email/password authentication keeps working in that state.

Verification and reset emails link to
`<APP_ORIGIN>/?page=auth&mode=verify|reset&token=...`. The dashboard opens the
matching form and prefills the token. Hosted startup requires complete SMTP
settings and an exact HTTPS public origin. Hosted Vercel Preview may use its
validated `VERCEL_URL` when `APP_ORIGIN` is unset. Production requires explicit
`APP_ORIGIN`. SMTP error logs omit recipients, tokens, provider responses, and
credentials.

### Profiles and imported observations

- `POST /api-profiles` registers metadata and returns `201`. It accepts `name` and optional `baseUrl`, `notes`, and `authAck`.
- `GET /api-profiles` returns the caller's profiles. `GET /api-profiles/:id` includes import summaries and inspection snapshots.
- `DELETE /api-profiles/:id` returns `200` after deleting the owned profile and associated imports, snapshots, and policies.
- `POST /api-profiles/:id/import-preview` validates a CSV or JSON request. `POST /api-profiles/:id/imports` validates and saves it. `GET /observation-imports/:id` returns the owned trace and sanitized records.
- `DELETE /observation-imports/:id` returns `204` with an empty body after deletion. Missing and cross-account records return `404`. [Import format and mapping](api-observations.md)

### Phase 8 Inspection & Outbound Safety Endpoints

- `POST /api-profiles/:id/inspect`: Performs a one-shot read-only HTTPS request to extract reported rate-limit headers (`ratelimit-*`, `x-ratelimit-*`, `retry-after`). The profile owner must have a verified email and send `authAck: true`. SSRF checks and account, profile, host, and global budgets apply.
- `POST /api-profiles/:id/observe`: Performs a bounded observation run with an integer `requestCount` from 2 to 25 and an integer `interArrivalMs` from 2000 to 60000. The profile owner must have a verified email and send `authAck: true` on each call. The run halts on 429, quota exhaustion, or indeterminate responses. In hosted mode, the worst-case request timeouts plus scheduled waits must fit within 240 seconds (`OBSERVATION_SCHEDULE_TOO_LONG`, 422). A delayed run can stop early and save partial observations.
- `GET /api-profiles/:id/inspections`: Returns historical inspection snapshots with extracted limits and duration.

### Phase 8 Client Policy Advisor & Policy Simulation

- `POST /api-profiles/:id/policy`: Generates client recommendations. Send `{}` for header-based or generic guidance, or `{"inferenceId":"<uuid>","importId":"<uuid>"}` to use a saved inference. The import must belong to the selected profile and its observable trace must match the inference. Raw `inferenceResult` payloads are no longer accepted; callers must save the import and inference and provide their IDs. Returns JSON, Markdown, and copyable JavaScript.
  When inference has tied-best candidates, the advisor reports the smallest conservative capacity across them, uses the slowest derived pacing interval, and limits suggested concurrency to one. The capacity unit is candidate-dependent; it is not a guarantee about the provider's actual limiter. Generated queue recommendations never exceed 1,000 requests and concurrency never exceeds five. If an inferred interval or cooldown cannot be represented safely by the generated timer arithmetic, policy generation returns 422 instead of saving a malformed policy.
  The exported JavaScript helper retries only GET and HEAD. The policy sets a maximum retry delay of up to one day, including jitter. If a `Retry-After` value is unrepresentable or requires a longer pause than the configured maximum, the helper returns the current 429, halts the instance, and rejects queued and future requests. A malformed saved policy returns `503 SAVED_POLICY_INVALID` when loaded.
- `GET /api-profiles/:id/policy`: Retrieves the saved client policy for an API profile.
- `POST /api-profiles/:id/simulate-policy`: Simulates a virtual workload comparing unpaced bursts against the recommended client pacing policy using a discrete-event virtual clock. Send an object with optional `model`, `parameters`, `policy`, and `workload`; `{}` uses defaults. `workload` accepts only `count` (integer 1–100, default 30) and `arrivalPattern` (`burst_then_steady`); the unpaced pattern is fixed. `policy.suggestedIntervalMs.value` must be a positive finite number, and the paced duration cannot exceed 86,400,000 ms. Invalid values return 422.
- `POST /api-profiles/compare`: Generates side-by-side comparison of 2 registered API profiles (endpoints, reported limits, observation counts, and recommended policies).

## Errors

Errors use `{ "error": { "code": "...", "message": "..." } }`. Malformed JSON and invalid authentication input return `400`. Private routes without a valid session return `401`. Disallowed browser origins and rejected CSRF checks return `403`. Duplicate signup outside the recovery flow returns `409 ACCOUNT_EXISTS`. Missing or inaccessible records return `404`. Unsupported media or encoding returns `415`, oversized bodies return `413`, and invalid schema or computation bounds return `422`. Rate and concurrency limits return `429`. Database or storage capacity failures return `503`. Unexpected failures return a sanitized `500`.

## Local setup and operating notes

Copy `.env.example` to `.env`, set `DATABASE_URL` and `DIRECT_URL` to a local
PostgreSQL database, then run `npm ci`, `npx prisma generate`, `npx prisma migrate deploy`, and `npm start`.
`HOST` defaults to `127.0.0.1`; non-loopback bindings are rejected. `PORT`
defaults to `3000`. The standalone process uses up to five direct database connections,
a two-second connection and pool wait timeout, a five-second statement timeout,
a six-second query timeout, and a 30-second inbound request timeout. Hosted mode
uses a pool of one and applies the statement timeout through the database role
when using PgBouncer. `GET /ready` checks database
readiness and the required migration set; `GET /health` is liveness only. Browser
origins are restricted to exact loopback origins and CORS is not enabled.

Authentication is available in both access modes: email/password sign-up with verification, sign-in, password reset, and optional Google OAuth. Local-only mode binds to loopback and is intended for one local operator. Hosted mode requires HTTPS, `__Host-` cookies, exact configured origins, and a PostgreSQL-backed shared authentication limiter. The application enforces general and expensive-operation request limits, an in-process concurrency cap, and per-table stored-record caps. When a table is full, writes fail with `503 STORAGE_CAPACITY_REACHED`; no rows are automatically deleted. See [security-and-operations.md](security-and-operations.md) for deployment requirements and limits.

## Persistence and migrations

Prisma migrations in `prisma/migrations/` are authoritative and are recorded in
`_prisma_migrations`. `001_create_run_records` creates the run/result and
benchmark tables; `002_api_observations` adds API profiles, imported
observations, inspections, policies, and budgets; `003_auth_and_platform` adds
users, sessions, tokens, audit events, and nullable ownership columns.
`004_analysis_ownership` attaches new analysis records to their owner. Existing
ownerless analysis rows are retained but inaccessible through the API; an
operator must determine provenance before any deliberate reassignment. `005_session_activity`
tracks session activity for idle expiry without extending existing sessions at migration.
`006_lease_ownership` adds owner tokens to outbound concurrency leases and expires old leases during upgrade. `007_schema_alignment` makes account deletion remove owned profiles, snapshots, and policies. It backfills missing snapshot and policy owners only when the parent profile has a known owner and adds retention indexes. Apply with `npx prisma migrate deploy` and verify with `npx prisma migrate status`.

The legacy `schema_migrations` SQL runner is retired and fails with a Prisma
instruction without touching the database. Repository queries use parameterized
values; schema identifiers and SQL statements are fixed in source.
