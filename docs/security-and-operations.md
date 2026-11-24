# Security and operations

## Supported access mode

Local-only mode is intended for one operator on one machine. The API binds only
to a loopback address (`127.0.0.1`, `::1`, or `localhost`); startup rejects
`0.0.0.0` and other remote bindings. Loopback is not per-user authentication: any
local process or OS account that can reach the port can call the API. Local
production mode additionally requires `LIMITSCOPE_ACCESS_MODE=local-only` and an
existing frontend build. The React client is served by Express from `dist/client`,
with `/api/v1` handled before the HTML fallback. Unknown API paths remain JSON 404
responses.

Two access modes exist. `local-only` is the default: the API binds to loopback, uses the legacy cookie names over HTTP, and keeps rate-limit counters in process memory. `hosted` is for a deployed HTTPS environment: it requires `LIMITSCOPE_ACCESS_MODE=hosted`, exact configured origins, one trusted proxy hop, `__Host-` cookies, and the durable shared authentication rate limiter. A deployed Vercel function (`VERCEL_ENV=production` or `preview`) refuses to start unless the mode is `hosted`. Do not run `local-only` on a public host.

Authentication exists in both modes: users sign up with email and password, verify their email, sign in, reset passwords, and may use Google OAuth when configured. Authentication is not authorization to inspect arbitrary third-party systems; the outbound guardrails below still apply. The app does not enable CORS. It allows the exact configured origins plus `ALLOWED_ORIGINS`; hosted values must be exact HTTPS origins. Origin validation is a browser boundary, not authentication; non-browser callers may omit the header.

## Request and computation bounds

All `/api/v1` requests are bounded by the existing strict JSON shape and 256 KiB body limit. The API also applies:

| Guard | Default |
| --- | ---: |
| API requests per socket peer | 120 per minute |
| Simulation, inference, experiment, and benchmark POSTs per socket peer | 8 per minute |
| Simultaneous expensive API operations per process | 2 |
| Tracked peer buckets per rate limiter | 512 |
| Generated simulation | 2,000 requests, one virtual day |
| Inference | 100 candidates, 2,000 observations, 25,000 replays |
| Experiment selection | 20 candidates, 20 schedules, 10 requests per schedule, 20,000 replays |
| Persisted simulations, inference results, experiments | 1,000 rows per table |
| Persisted benchmark summaries | 250 rows |
| Accounts | 5,000 globally |
| API profiles | 100 globally; 20 per account |
| Observation imports | 500 globally; 100 per account; 50 per profile |

Rate-limit keys come from the socket peer address locally. In hosted mode Express trusts exactly one proxy hop and Vercel overwrites `X-Forwarded-For` with the client address; client-supplied forwarding headers are never trusted. Hosted general and expensive request-rate counters use transactional PostgreSQL windows across instances and fail closed with `503 RATE_LIMIT_UNAVAILABLE` when the store fails. The simultaneous expensive-operation gate remains per-instance, so its limit of two is not a fleet-wide bound; verify deployment-level concurrency controls before relying on it as a global cap. Local mode uses in-memory counters. Hosted authentication limits use the separate durable shared scope described below. At the stored-row cap, writes fail with `503 STORAGE_CAPACITY_REACHED`; user records are never automatically deleted. Users can delete their analysis records, profiles, and individual observation imports through owner-checked APIs. An operator-run command can prune expired ephemeral rows as described below. Export and back up records before other maintenance.

The benchmark endpoint always uses the fixed seeded benchmark suite. No API accepts a target URL, hostname, uploaded code, script, proxy configuration, or custom benchmark executable. Simulation and inference modules make no network requests. PostgreSQL, Google OAuth endpoints (when configured), and the configured email transport are the application's network dependencies; package installation, audits, and CI require their ordinary registry and runner network access.

## Authentication and session security

### Request diagnostics

Every HTTP response carries a generated `X-Request-Id`. JSON log events include
`entryPoint: "http"`, the request ID, method, matched route template, status,
and elapsed milliseconds. Database and unexpected failures also emit a
`request_failure` event with a stable error code; readiness failure emits
`readiness_failure`. Log fields exclude request bodies, raw URLs, query
parameters, authorization headers, account identifiers, and error messages.
Use aggregated `http_request` events to track request volume, 5xx rate, and
latency percentiles; group by route template and status class. These events
are emitted per invocation; production alerting and aggregation still require
a configured log sink.

- **Password Security**: Argon2id via `@node-rs/argon2` with high-memory, multi-iteration parameters. Passwords are never stored in plaintext or logged.
- **Sessions & Cookies**: High-entropy session tokens are stored as SHA-256 hashes in PostgreSQL and sent in `HttpOnly`, `SameSite=Lax`, `Path=/` cookies. Hosted mode issues and accepts only `__Host-limitscope_session` and `__Host-limitscope_csrf` (`Secure`, no `Domain`); local HTTP development uses `limitscope_session` and `limitscope_csrf`. Hosted mode deliberately does not accept the legacy names: a sibling subdomain can plant a `Domain=` legacy cookie, which would be a session-fixation primitive. Hosted users therefore sign in once after upgrading to the prefixed names. Sessions expire after seven days or 24 hours of inactivity; activity writes are limited to at most once per minute per session under ordinary sequential use. Existing sessions retain their creation time as the initial activity timestamp during migration.
- **CSRF Defense**: State-changing requests that carry a session cookie require a double-submit match between the CSRF cookie and the `x-csrf-token` header, compared in constant time. Pre-authentication endpoints (sign-in, sign-up, forgot/reset password, verify/resend verification) are exempt because they are covered by the Origin guard, require JSON bodies, and must work before a session cookie exists. Bearer-token requests carry no ambient credential and are not CSRF-checked.
- **Session Revocation**: Explicit sign-out soft-revokes the session (`revoked_at`) and clears both current and legacy cookie names. Password changes and resets revoke all of the user's sessions. Session rotation creates the replacement and revokes the previous token in one transaction. Password sign-in locks the user row and checks that the verified password hash is still current, so a concurrent reset cannot leave an old-password session active.
- **Google OAuth 2.0**: Server-side authorization-code flow using `google-auth-library` with S256 PKCE. State, OIDC nonce, and the PKCE verifier are generated with cryptographic randomness, stored in short-lived `HttpOnly` cookies (prefixed in hosted mode), compared in constant time, and cleared on completion or failure. The verifier is mandatory at token exchange. Every callback branch — success, provider error/cancellation, and code-less hits — requires the state cookie issued to that browser, so a forged callback cannot end or imitate someone else's handshake. The ID token's signature, issuer, audience, and expiry are verified by the library; the audience check is mandatory. `email_verified` must be `true`. Accounts are linked by verified email only; an existing local account whose email is not verified is never attached automatically. Callback errors return the browser to a pre-approved origin with a non-sensitive message. Audit events record only provider and outcome/reason — never codes, tokens, subjects, verifiers, or email addresses.
- **Per-Action Rate Limiting** (fixed windows, keyed by client IP):
  - Sign-in: 10 per 15 minutes.
  - Sign-up: 10 per hour.
  - Email verification: 10 per hour; resend verification: 5 per hour (separate budgets).
  - Forgot password: 5 per hour; reset password: 10 per hour.
  - Google callback: 30 per 15 minutes.

  Hosted mode reserves these limits in the durable `request_budgets` table through `checkAndReserveBudgetBatch`, so one window applies across instances. If the store fails, authentication throttling fails closed with `503 AUTH_RATE_LIMIT_UNAVAILABLE` rather than falling back to per-instance counters. Local mode uses an in-memory store. Expired authentication rows are pruned best-effort (older than two hours); an index on `(scope_type, window_start)` is implemented in `request_budgets` for efficient bounded retention pruning and rate-limit lookups.

## Hosted (Vercel) deployment

Set `LIMITSCOPE_ACCESS_MODE=hosted` and an exact HTTPS `APP_ORIGIN` with no
path or trailing slash. In a Vercel Preview deployment only, an unset
`APP_ORIGIN` resolves to the platform supplied `VERCEL_URL` after validating its
`.vercel.app` hostname. Production and other hosted deployments still require an
explicit `APP_ORIGIN`. Add exact `ALLOWED_ORIGINS` when additional browser origins
are needed. For every environment you deploy, set:

- `DATABASE_URL` — pooled runtime connection, `sslmode=verify-full` for Neon.
- `DIRECT_URL` — direct connection used by Prisma migrate/status.
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`,
  `EMAIL_FROM` — complete SMTP configuration. Startup fails if any is missing or
  malformed. Port 587 requires `SMTP_SECURE=false` and STARTTLS; the transport
  has connection, greeting, and socket timeouts.
- Google OAuth credentials and the exact redirect URI when Google sign-in is
  enabled.

`vercel.json` runs `prisma generate` and the production build. Apply migrations
separately with `npx prisma migrate deploy` and verify with
`npx prisma migrate status` before promoting. Do not set `HOST`/`PORT` for the
serverless function. `VERCEL=1` with `VERCEL_ENV=production` or `preview` fails
fast unless the access mode is `hosted`. The Vercel entrypoint also checks the
required migration set before non-health routes on a cold start and returns a
sanitized `503` if the schema is not ready. Vercel supplies and overwrites
`X-Forwarded-For`; the app trusts one hop.

Set `APP_ORIGIN` for each custom domain that must send working email links and
OAuth callbacks. Preview deployments without it use their own unique Vercel URL,
which requires Vercel Authentication to access the resulting links. Deployments
that share an explicit `APP_ORIGIN` send links to that origin.

`.vercelignore` excludes `.env`, `.env.*` (except `.env.example`), and private
key files from uploads. Treat that as defense-in-depth, not a substitute for
keeping secrets in Vercel Project Settings. Hosted general API request-rate
windows are shared through PostgreSQL; the simultaneous expensive-operation
gate remains per-instance. Add a fleet-wide concurrency control before relying
on that cap globally. This document does not assert that any particular deployment is
configured or verified.

## Outbound request guardrails & anti-DDoS

LimitScope provides authorized endpoint inspection with strict security guardrails:
- **SSRF Prevention**: Strict HTTPS only. Resolves target hostname prior to TCP connection. Unconditionally blocks private IPv4 (RFC 1918), private IPv6 (RFC 4193), loopback (`127.0.0.0/8`, `::1`), link-local (`169.254.0.0/16`, `fe80::/10`), and cloud metadata (`169.254.169.254`, `metadata.google.internal`) IP addresses.
- **DNS Rebinding Defense**: Connects to the resolved IP directly while preserving the SNI hostname, eliminating time-of-check to time-of-use DNS rebinding vulnerabilities.
- **Outbound timeout**: Each inspection request's timeout includes DNS resolution and HTTPS transport. A DNS result arriving after the deadline cannot start a connection.
- **Persistent Outbound Request Budgets**:
  - Profile Limit: Maximum 30 requests / hour and 100 / day.
  - Host Limit: Maximum 30 requests / hour and 100 / day.
  - Global Limit: Maximum 60 requests / hour and 200 / day.
- **Concurrency Guard**: Maximum 1 controlled observation run active globally.
- **Hosted execution budget**: The Vercel API function is configured for 300 seconds. Observation schedules on Vercel are limited to 240 seconds of planned waits and request timeouts, leaving a 60-second margin for setup and persistence. A delayed run stops before starting another request when that margin is at risk. Hosted active inspection stays disabled by default and requires deployed timeout, lease, and persistence verification before enablement.
- **Auto-Halt Circuit Breakers**: Observation runs halt immediately on HTTP 429, 401/403, quota exhaustion, or unexpected redirects.

## Local production-mode run

Use a local PostgreSQL database. Copy `.env.example` to `.env`, replace
placeholders, and leave `HOST=127.0.0.1`. Use a dedicated runtime role. After
each migration, the schema owner should review the required grants before
deploying the application:

```sql
GRANT USAGE ON SCHEMA public TO limitscope_runtime;
GRANT SELECT, INSERT, UPDATE ON users TO limitscope_runtime;
GRANT SELECT, INSERT ON accounts, inspection_snapshots, client_policies TO limitscope_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON sessions, request_budgets TO limitscope_runtime;
GRANT SELECT, INSERT, DELETE ON verification_tokens, password_reset_tokens,
  api_profiles, api_observation_imports, simulation_runs, inference_runs,
  experiment_results, benchmark_summaries TO limitscope_runtime;
GRANT INSERT ON audit_events TO limitscope_runtime;
GRANT SELECT ON _prisma_migrations TO limitscope_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO limitscope_runtime;
```

The runtime role needs advisory-lock access but no DDL, `TRUNCATE`, or broad
table ownership. The `DELETE` grants cover token consumption, owner-initiated
deletion, and ephemeral cleanup. Audit writes use Prisma `createMany()` so the
role does not need `SELECT` on `audit_events`. A PostgreSQL 16 integration test
checks auth, analysis, profile, import, policy, budget, lease and audit
repository paths with these grants. Use a separate
owner/migration role through `DIRECT_URL` when preparing schema. Local
development may use the same URL for `DATABASE_URL` and `DIRECT_URL`.

```sh
npm ci
npm run build
NODE_ENV=production LIMITSCOPE_ACCESS_MODE=local-only npx prisma migrate deploy
NODE_ENV=production LIMITSCOPE_ACCESS_MODE=local-only npx prisma migrate status
NODE_ENV=production LIMITSCOPE_ACCESS_MODE=local-only npm start
```

Set these values in the local `.env` for repeat use. `DATABASE_URL` is required
by the app; `DIRECT_URL` is required by Prisma migrate/status. If the runtime URL
points to a remote PostgreSQL host while `NODE_ENV=production`, it must specify
`sslmode=verify-full`; local database URLs may use a local connection. Neon
examples use `sslmode=verify-full`. TLS certificate verification was validated as
configuration logic, not against a remote provider. `ALLOWED_ORIGINS` may contain
only exact loopback origins. `PORT` defaults to 3000, and `HOST` must remain
loopback. Startup checks that PostgreSQL responds and that every required Prisma
migration (`001_create_run_records` through `006_lease_ownership`) has
`finished_at` set and `rolled_back_at` null before
it listens.

The server uses Helmet, disables `X-Powered-By` and proxy trust, marks API
responses `no-store`, validates browser origins, caps JSON request bodies,
sanitizes errors, and sets HTTP timeouts. `/api/v1/health` is process liveness;
`/api/v1/ready` checks the database and required migration set. The server
closes the HTTP listener before ending the connection pool on SIGINT/SIGTERM.

## Database operations

Prisma migrations in `prisma/migrations/` are authoritative and are recorded in
`_prisma_migrations`. The legacy SQL runner (`src/db/migrate.js`) is retired and
fails without touching the database; do not run it against a Prisma-managed
database. Apply and verify migrations before starting the service:

```sh
npx prisma migrate deploy
npx prisma migrate status
```

Prisma does not run down-migrations automatically. Never edit an applied
migration file or delete rows from `_prisma_migrations`. Rollback strategy is a
reviewed forward-fix migration, or restore the pre-deploy backup into a new
database and switch `DATABASE_URL`/`DIRECT_URL` after verification. Test the
rollback plan on a disposable database, not production.

Back up with PostgreSQL's custom archive format and restore into a new database.
Use libpq environment/service settings and a protected password file so the
credential is not in command arguments. Run as an operator role with backup and
database-creation privileges, not the application runtime role:

```sh
umask 077
backup_file=/protected/backups/limitscope-backup.dump
pg_dump -Fc --no-owner --file "$backup_file"
pg_restore --list "$backup_file" > "$backup_file.list"
createdb limitscope_restore_review
pg_restore --exit-on-error --no-owner --dbname limitscope_restore_review "$backup_file"
```

For this example, point libpq at the source for `pg_dump`, then at the intended
restore server for `createdb` and `pg_restore`. Confirm `prisma migrate status`
against the restored database, query known owner-scoped records and row counts,
and exercise `/ready` with an isolated staging process pointed at the restore.
Keep the original database intact. Only after verification should an operator
switch `DATABASE_URL` and `DIRECT_URL` to the restored database and restart or
redeploy the application. The previous URLs remain the rollback path until the
new instance passes health, authentication, and representative analysis checks.
Store backup encryption keys separately from the archive and test recovery
periodically. A local PostgreSQL 16 drill restored all six migrations and the
pre-backup marker while excluding a row written after the backup; hosted
recovery timing and provider-specific behavior remain unverified. Rotate database credentials by
creating/replacing the role credential, updating the secret source, restarting
the process, verifying `/ready`, then revoking the old credential. Do not paste
credentials into logs or frontend variables. Keep local `.env` files mode `0600`;
the repository's `.vercelignore` excludes them from Vercel uploads.

### Retention strategy

There is no automatic backup or restore mechanism. User-owned analysis records,
profiles, and imports are retained until their owner deletes them or an operator
performs a separately reviewed archival run. Expired sessions and tokens, plus
completed request-budget windows, can be pruned by the bounded operator command:

```sh
npm run retention:prune
npm run retention:prune -- --apply
```

The first command reports eligible counts without deleting anything. The
second deletes in batches of at most 500 rows per table, up to 20 batches per
run. It targets verification and reset tokens seven days after expiry,
sessions 30 days after expiry or revocation, and non-lease budget windows two
days after their start. Active distributed lease rows are excluded even though
their window starts at the Unix epoch. Review the preview and backup before
running `--apply`; re-run the preview if the reported `remaining` counts are
nonzero. No production schedule is configured for this command.
Per-table row caps stop indefinite growth through the application, but row-count
caps do not guarantee a precise disk quota because PostgreSQL indexes, row sizes,
and table bloat vary. Monitor free disk space and database size.

A safe retention runbook is operator-led and reviewed before execution:

1. Export the rows you intend to remove, plus a manifest with table, cutoff,
   row count, and checksum, to encrypted storage.
2. Verify a restore into a separate database before deleting the source rows.
3. Delete in small batches by `created_at`/`window_start` cutoff, never by a
   broad `TRUNCATE`, and keep authentication rows longer than their token/session
   lifetimes.
4. Re-run `/ready` and representative reads after each batch.
5. Record the change and keep the export until the review window closes.

The ephemeral cleanup command does not remove user-owned records. Reaching a
user-data row cap requires operator-led export and a separately reviewed
maintenance change, or owner deletion through the API.

### Ownership backfill

Migration `003_auth_and_platform` adds nullable `user_id` ownership columns.
Rows created before authentication may therefore have `user_id IS NULL`. The
repository only returns user-scoped rows to an authenticated user, so unowned
legacy rows are not silently claimed by the first account that signs in.

Before enabling multi-user access to an existing dataset, choose and get approval
for one of these options:

- **Greenfield:** treat unowned rows as disposable test data and archive the
  database before starting fresh.
- **Export/claim:** export unowned rows, review them, then attach them only to a
  verified owner with an explicit, reviewed SQL update (not an automatic
  first-user claim).
- **Read-only archive:** keep the old database as an archive and do not merge
  unowned rows into the authenticated deployment.

Count unowned rows first; do not modify ownership in this release:

```sql
SELECT 'api_profiles' AS table_name, count(*) FROM api_profiles WHERE user_id IS NULL
UNION ALL SELECT 'inspection_snapshots', count(*) FROM inspection_snapshots WHERE user_id IS NULL
UNION ALL SELECT 'client_policies', count(*) FROM client_policies WHERE user_id IS NULL;
```

## Dependencies and CI

`.npmrc` disables dependency lifecycle scripts during install. `npm ci` uses the
committed lockfile. CI runs on Node.js 22.13.0, the latest Node.js 22 line, and
Node.js 24, with PostgreSQL 16. It sets both `DATABASE_URL` and `DIRECT_URL`,
runs `prisma validate`, `migrate deploy`, and `migrate status`, then creates a
fresh database and repeats deploy/status to prove the migration set applies from
empty. It runs the backend/integration tests with an explicit
`LIMITSCOPE_TEST_DATABASE_URL`, frontend tests, lint, build, audit, and benchmark
smoke command. The workflow definition is not evidence of a hosted run. Check
Actions results before release.

Run locally:

```sh
npm audit --audit-level=high
npm test
npm run test:frontend
npm run lint
npm run build
npm run benchmark
```

## Release limitations

This configuration is not a claim of universal misuse prevention or globally
complete limiter identification. Hosted mode adds HTTPS-only cookies, a shared
authentication and general API rate limiters, and trusted-proxy handling. The
simultaneous expensive-operation gate remains per-instance; verify fleet-wide
concurrency enforcement before treating it as a global cap.

No deployment, real SMTP delivery, Google OAuth round trip, Neon/Vercel
integration, custom-domain behavior, or production database behavior was
verified while preparing this document. Before promoting a remote deployment:
verify the hosted environment variables, apply and verify migrations, exercise
sign-up/sign-in/verification/reset and Google OAuth against the real origin,
confirm a verification and reset email link uses the real `APP_ORIGIN`, confirm
cross-instance limit behavior, configure monitoring and backup/retention, and
complete a deployment-specific threat review.
