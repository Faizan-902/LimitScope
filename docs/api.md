# Version 1 API

The API runs at `/api/v1`. It accepts JSON only. Responses that create records return a stable UUID and UTC creation timestamp. Every successful computation that is persisted fails with `503 DATABASE_UNAVAILABLE` if its write fails; the API does not return a success response for an unpersisted result.

## Limits

| Input | API bound |
| --- | ---: |
| JSON request body | 256 KiB |
| Generated simulation | 2,000 requests; duration at most the simulation limit (one day) |
| Inference | 2,000 observations, 100 candidates, 25,000 candidate-request evaluations |
| Experiment selection | 20 candidates, 20 schedules, 10 requests per schedule, 20,000 candidate-request evaluations |
| Benchmark history page | 1–100 records, default 20 |
| All API requests per TCP peer | 120 per minute |
| Expensive POST operations per TCP peer | 8 per minute |
| Concurrent expensive operations per process | 2 |
| Persisted simulations, inference results, experiments | 1,000 rows per table |
| Persisted benchmark summaries | 250 rows |

Invalid or excessive requests are rejected before invoking the expensive domain operation; inputs are never silently truncated. Simulation uses the Phase 2 trace schema and accepts its documented workload and optional noise fields. Model parameter keys are exact: fixed-window/sliding-log/sliding-counter use `{ "limit": 2, "windowMs": 100 }`; token-bucket uses `{ "capacity": 2, "refillRatePerSecond": 7 }`; leaky-bucket uses `{ "maxQueueSize": 2, "leakRatePerSecond": 7 }`.

## Routes

### `GET /health`

Returns `{ "status": "ok" }`. This is process liveness, not a database readiness check; it exposes no connection information.

### `GET /ready`

Returns `{ "status": "ready" }` only when PostgreSQL responds and all required
Prisma migrations (`001_create_run_records`, `002_api_observations`,
`003_auth_and_platform`) are finished and not rolled back. Otherwise it returns a
sanitized `503 DATABASE_UNAVAILABLE` error. Startup performs the same check before
opening the listener.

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
      { "requestId": "request-1", "timestampMs": 0, "accepted": true },
      { "requestId": "request-2", "timestampMs": 0, "accepted": false },
      { "requestId": "request-3", "timestampMs": 0, "accepted": false }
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
  "trace": { "schemaVersion": 1, "metadata": { "requestCount": 1, "durationMs": 0, "seed": null, "workload": { "type": "burst" }, "noise": { "enabled": false, "rate": 0, "seed": null, "alteredObservations": 0 } }, "observations": [{ "requestId": "request-1", "timestampMs": 0, "accepted": true }] },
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
- `GET /auth/me`: Returns the currently authenticated user identity and verified status.
- `POST /auth/verify-email`: Validates a single-use token hash and marks the email verified.
- `POST /auth/resend-verification`: Issues a new expiring verification token for an unverified account. The response is generic even if delivery fails.
- `POST /auth/forgot-password`: Generates an expiring reset token for a registered account. The response is generic `200` for known and unknown addresses, including delivery failure, to avoid account enumeration.
- `POST /auth/reset-password`: Consumes the reset token, updates the password, and revokes all active sessions.
- `GET /auth/google/url`: Returns the Google authorization URL. State and nonce are always generated server-side and bound to the browser with `HttpOnly` cookies. Optional `returnTo` must be an exact allowed origin.
- `GET /auth/google/callback`: Google's redirect target. Every branch (success, provider error/cancellation, missing code) requires the state cookie issued to this browser; a missing or mismatched state is reported as an expired session. On success it exchanges the code, validates the ID token (signature, issuer, audience, expiry, verified email), links or creates the account, starts a session, and redirects the browser back to the frontend. Failures redirect with a safe `authError` message and clear the one-time OAuth cookies.
- `GET /auth/google/status`: Returns `{ configured, redirectUri }`. `configured` is `false` whenever `GOOGLE_CLIENT_ID` or `GOOGLE_CLIENT_SECRET` is empty; email/password authentication keeps working in that state.

Verification and reset emails link to
`<APP_ORIGIN>/?page=auth&mode=verify|reset&token=...`. The dashboard opens the
matching form and prefills the token. Hosted startup requires an exact HTTPS
`APP_ORIGIN` and complete SMTP settings; links never fall back to localhost or
`VERCEL_URL`. SMTP delivery failures are logged generically without recipient,
token, provider response, or credentials.

### Phase 8 Inspection & Outbound Safety Endpoints

- `POST /api-profiles/:id/inspect`: Performs a one-shot read-only HTTPS request to extract authoritative rate-limit headers (`ratelimit-*`, `retry-after`). Requires operator authorization acknowledgment (`authAck: true`). Enforces SSRF guard and budget limits.
- `POST /api-profiles/:id/observe`: Performs a bounded controlled observation run (2 to 25 requests, minimum 2000ms inter-arrival). Halts immediately on 429, quota exhaustion, or authorization errors.
- `GET /api-profiles/:id/inspections`: Returns historical inspection snapshots with extracted limits and duration.

### Phase 8 Client Policy Advisor & Policy Simulation

- `POST /api-profiles/:id/policy`: Generates algorithm-aware client recommendations (safe request budget, suggested pacing interval, cooldown delay, in-flight concurrency) based on inferred limiter models. Returns JSON, Markdown report, and copyable JS client middleware.
- `GET /api-profiles/:id/policy`: Retrieves the saved client policy for an API profile.
- `POST /api-profiles/:id/simulate-policy`: Simulates a virtual workload comparing unpaced bursts against the recommended client pacing policy using a discrete-event virtual clock.
- `POST /api-profiles/compare`: Generates side-by-side comparison of 2 registered API profiles (endpoints, reported limits, observation counts, and recommended policies).

## Errors

Errors use `{ "error": { "code": "...", "message": "..." } }`. Malformed JSON is `400`, unsupported body encoding or media types are `415`, oversized JSON is `413`, schema or resource-bound violations are `422`, disallowed browser origins are `403`, rate/concurrency limits are `429`, missing records/routes are `404`, database operation failures or stored-row capacity are `503`, and unexpected failures are sanitized `500` responses. Error bodies never contain stack traces or database URLs.

## Local setup and operating notes

Copy `.env.example` to `.env`, set `DATABASE_URL` and `DIRECT_URL` to a local
PostgreSQL database, then run `npx prisma migrate deploy` and `npm start`.
`HOST` defaults to `127.0.0.1`; non-loopback bindings are rejected. `PORT`
defaults to `3000`. The process uses a maximum 5-connection pool, 2-second
connection timeout, 5-second statement timeout, 6-second query timeout, 30-second
request timeout, and graceful pool shutdown. `GET /ready` checks database
readiness and the required migration set; `GET /health` is liveness only. Browser
origins are restricted to exact loopback origins and CORS is not enabled.

Authentication is available in both access modes: email/password sign-up with verification, sign-in, password reset, and optional Google OAuth. Local-only mode binds to loopback and is intended for one local operator. Hosted mode requires HTTPS, `__Host-` cookies, exact configured origins, and a PostgreSQL-backed shared authentication limiter. The application enforces general and expensive-operation request limits, an in-process concurrency cap, and per-table stored-record caps. When a table is full, writes fail with `503 STORAGE_CAPACITY_REACHED`; no rows are automatically deleted. See [security-and-operations.md](security-and-operations.md) for deployment requirements and limits.

## Persistence and migrations

Prisma migrations in `prisma/migrations/` are authoritative and are recorded in
`_prisma_migrations`. `001_create_run_records` creates the run/result and
benchmark tables; `002_api_observations` adds API profiles, imported
observations, inspections, policies, and budgets; `003_auth_and_platform` adds
users, sessions, tokens, audit events, and nullable ownership columns. Apply and
verify with `npx prisma migrate deploy` and `npx prisma migrate status`.

The legacy `schema_migrations` SQL runner is retired and fails with a Prisma
instruction without touching the database. Repository queries use parameterized
values; schema identifiers and SQL statements are fixed in source.
