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

Rate-limit keys come from the socket peer address locally. In hosted mode Express trusts exactly one proxy hop and Vercel overwrites `X-Forwarded-For` with the client address; client-supplied forwarding headers are never trusted. The general API counters and concurrency gate remain per-instance defense-in-depth in hosted mode. Do not describe them as global limits: use platform edge/WAF rate limits, or replace them with a shared store before relying on a fleet-wide budget. Authentication limits are the exception: hosted mode uses the durable shared limiter described below. At the stored-row cap, writes fail with `503 STORAGE_CAPACITY_REACHED`; old rows are not automatically deleted. Export and back up records before any separately approved maintenance. Large or repeated reads are rate-limited too. There is no automatic retention job or delete API.

The benchmark endpoint always uses the fixed seeded benchmark suite. No API accepts a target URL, hostname, uploaded code, script, proxy configuration, or custom benchmark executable. Simulation and inference modules make no network requests. PostgreSQL, Google OAuth endpoints (when configured), and the configured email transport are the application's network dependencies; package installation, audits, and CI require their ordinary registry and runner network access.

## Authentication and session security

- **Password Security**: Argon2id via `@node-rs/argon2` with high-memory, multi-iteration parameters. Passwords are never stored in plaintext or logged.
- **Sessions & Cookies**: High-entropy session tokens are stored as SHA-256 hashes in PostgreSQL and sent in `HttpOnly`, `SameSite=Lax`, `Path=/` cookies. Hosted mode issues and accepts only `__Host-limitscope_session` and `__Host-limitscope_csrf` (`Secure`, no `Domain`); local HTTP development uses `limitscope_session` and `limitscope_csrf`. Hosted mode deliberately does not accept the legacy names: a sibling subdomain can plant a `Domain=` legacy cookie, which would be a session-fixation primitive. Hosted users therefore sign in once after upgrading to the prefixed names. Sessions have a 7-day absolute expiry and are also rejected when older than 24 hours, measured from creation (an idle-touch timestamp is a pending migration).
- **CSRF Defense**: State-changing requests that carry a session cookie require a double-submit match between the CSRF cookie and the `x-csrf-token` header, compared in constant time. Pre-authentication endpoints (sign-in, sign-up, forgot/reset password, verify/resend verification) are exempt because they are covered by the Origin guard, require JSON bodies, and must work before a session cookie exists. Bearer-token requests carry no ambient credential and are not CSRF-checked.
- **Session Revocation**: Explicit sign-out soft-revokes the session (`revoked_at`) and clears both current and legacy cookie names. Password changes and resets revoke all of the user's sessions. Session rotation on sign-in revokes the previous token.
- **Google OAuth 2.0**: Server-side authorization-code flow using `google-auth-library` with S256 PKCE. State, OIDC nonce, and the PKCE verifier are generated with cryptographic randomness, stored in short-lived `HttpOnly` cookies (prefixed in hosted mode), compared in constant time, and cleared on completion or failure. The verifier is mandatory at token exchange. Every callback branch — success, provider error/cancellation, and code-less hits — requires the state cookie issued to that browser, so a forged callback cannot end or imitate someone else's handshake. The ID token's signature, issuer, audience, and expiry are verified by the library; the audience check is mandatory. `email_verified` must be `true`. Accounts are linked by verified email only; an existing local account whose email is not verified is never attached automatically. Callback errors return the browser to a pre-approved origin with a non-sensitive message. Audit events record only provider and outcome/reason — never codes, tokens, subjects, verifiers, or email addresses.
- **Per-Action Rate Limiting** (fixed windows, keyed by client IP):
  - Sign-in: 10 per 15 minutes.
  - Sign-up: 10 per hour.
  - Email verification: 10 per hour; resend verification: 5 per hour (separate budgets).
  - Forgot password: 5 per hour; reset password: 10 per hour.
  - Google callback: 30 per 15 minutes.

  Hosted mode reserves these limits in the durable `request_budgets` table through `checkAndReserveBudgetBatch`, so one window applies across instances. If the store fails, authentication throttling fails closed with `503 AUTH_RATE_LIMIT_UNAVAILABLE` rather than falling back to per-instance counters. Local mode uses an in-memory store. Expired authentication rows are pruned best-effort (older than two hours); a `(scope_type, window_start)` index is recommended before high-volume use.

## Hosted (Vercel) deployment

Set `LIMITSCOPE_ACCESS_MODE=hosted` and an exact HTTPS `APP_ORIGIN` with no
path or trailing slash. `APP_ORIGIN` is required; `VERCEL_URL` is not used as a
silent fallback. Add exact `ALLOWED_ORIGINS` when additional browser origins are
needed. For every environment you deploy, set:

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

Set `APP_ORIGIN` for each preview or custom domain that must send working email
links and OAuth callbacks. Deployments that share a single `APP_ORIGIN` will
send links to that origin, not to the preview hostname.

`.vercelignore` excludes `.env`, `.env.*` (except `.env.example`), and private
key files from uploads. Treat that as defense-in-depth, not a substitute for
keeping secrets in Vercel Project Settings. The general API limiter and
concurrency gate remain per-instance; put global request/abuse limits at the
platform edge. This document does not assert that any particular deployment is
configured or verified.

## Outbound request guardrails & anti-DDoS

LimitScope provides authorized endpoint inspection with strict security guardrails:
- **SSRF Prevention**: Strict HTTPS only. Resolves target hostname prior to TCP connection. Unconditionally blocks private IPv4 (RFC 1918), private IPv6 (RFC 4193), loopback (`127.0.0.0/8`, `::1`), link-local (`169.254.0.0/16`, `fe80::/10`), and cloud metadata (`169.254.169.254`, `metadata.google.internal`) IP addresses.
- **DNS Rebinding Defense**: Connects to the resolved IP directly while preserving the SNI hostname, eliminating time-of-check to time-of-use DNS rebinding vulnerabilities.
- **Persistent Outbound Request Budgets**:
  - Profile Limit: Maximum 5 requests / hour.
  - Host Limit: Maximum 10 requests / hour.
  - Global Limit: Maximum 30 requests / hour.
- **Concurrency Guard**: Maximum 1 controlled observation run active globally.
- **Auto-Halt Circuit Breakers**: Observation runs halt immediately on HTTP 429, 401/403, quota exhaustion, or unexpected redirects.

## Local production-mode run

Use a local PostgreSQL database. Copy `.env.example` to `.env`, replace
placeholders, and leave `HOST=127.0.0.1`. Use a dedicated runtime role with only
the `SELECT`/`INSERT`/`UPDATE` privileges the application needs on its run and
authentication/session tables, plus `SELECT` on `_prisma_migrations`; it also
needs to acquire a PostgreSQL advisory lock. Use a separate owner/migration role
through `DIRECT_URL` when preparing schema. Do not grant the runtime role DDL.
Local development may use the same URL for `DATABASE_URL` and `DIRECT_URL`.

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
migration (`001_create_run_records`, `002_api_observations`, and
`003_auth_and_platform`) has `finished_at` set and `rolled_back_at` null before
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

Back up with PostgreSQL's `pg_dump` to a protected location; restore into a
separate database with `pg_restore`, verify migrations and record retrieval, then
switch the application URL. Store backup encryption keys separately from the
backup. Test recovery periodically. Rotate database credentials by
creating/replacing the role credential, updating the secret source, restarting
the process, verifying `/ready`, then revoking the old credential. Do not paste
credentials into logs or frontend variables. Keep local `.env` files mode `0600`;
the repository's `.vercelignore` excludes them from Vercel uploads.

### Retention strategy

There is no automatic backup, recovery, retention, or restore mechanism.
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

This repository does not ship that deletion job. Reaching a row cap requires
operator-led export and a separately approved maintenance change.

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
authentication limiter, and trusted-proxy handling, but the general API limiter
and concurrency gate are still per-instance; use platform edge controls for
global abuse limits.

No deployment, real SMTP delivery, Google OAuth round trip, Neon/Vercel
integration, custom-domain behavior, or production database behavior was
verified while preparing this document. Before promoting a remote deployment:
verify the hosted environment variables, apply and verify migrations, exercise
sign-up/sign-in/verification/reset and Google OAuth against the real origin,
confirm a verification and reset email link uses the real `APP_ORIGIN`, confirm
cross-instance limit behavior, configure monitoring and backup/retention, and
complete a deployment-specific threat review.
