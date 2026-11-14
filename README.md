# LimitScope

LimitScope is a simulation-first tool for comparing predefined rate-limiting models, finding models that produce indistinguishable observations, and selecting experiments that may distinguish them.

Phase 0 established the project foundation. Phase 1 implements a deterministic virtual clock and five rate-limiter models. Phase 2 adds bounded trace generation, optional seeded observation noise, and independent reference implementations. Phase 3 adds bounded finite-grid inference and ambiguity reporting. Phase 4 adds deterministic simulated-experiment selection and a fixed-seed benchmark runner. Phase 5 adds a bounded Express API and PostgreSQL persistence. Phase 6 adds the React dashboard. Later work adds email/password and Google authentication, Prisma-managed migrations, hosted-mode configuration, and readiness gates.

## Requirements

- Node.js 22.13 or later in the 22.x line, or 24 or later
- npm
- PostgreSQL 16 or later for persistence and database-backed tests

## Setup and checks

```sh
npm ci
npx prisma generate
npm test
npm run test:frontend
npm run lint
npm run build
npm audit --audit-level=high
npm run benchmark
```

Database-backed tests never fall back to `DATABASE_URL`. Set
`LIMITSCOPE_TEST_DATABASE_URL` to a disposable database whose name clearly
contains a test marker (for example `limitscope_test`) before running them; the
guard rejects development/production-looking names. Without that variable the
database tests skip. Importing Prisma loads the project `.env`, so this explicit
guard is what keeps `npm test` from writing to the development database.

Apply the Prisma schema to the test database before running the suite:

```sh
DATABASE_URL='postgresql://…/limitscope_test' \
DIRECT_URL='postgresql://…/limitscope_test' \
npx prisma migrate deploy
LIMITSCOPE_TEST_DATABASE_URL='postgresql://…/limitscope_test' npm test
```

## Run the API locally

Install PostgreSQL and create a local database and role. Copy `.env.example` to `.env`, then set `DATABASE_URL` and `DIRECT_URL` to PostgreSQL URLs for that database. Prisma migrations in `prisma/migrations/` are the only authoritative schema path; the retired SQL runner fails without touching the database.

```sh
npx prisma generate
npx prisma migrate deploy
npx prisma migrate status
npm start
```

The server listens on `127.0.0.1:3000` by default. `npm start` fails closed if PostgreSQL is unavailable or any required Prisma migration is missing, unfinished, or rolled back. See [docs/api.md](docs/api.md) for route examples, bounds, and retrieval behavior. The API supports only predefined simulations and does not accept arbitrary executable input.

In a second terminal, start the Vite dashboard:

```sh
npm run dev
```

Open **http://127.0.0.1:5173** in your browser. Do not open `src/client/index.html` as a file; the React app needs to be served by Vite. Vite proxies `/api` to the local Express server on port `3000`; the browser uses only the API and never connects to PostgreSQL. If the API is stopped, the dashboard remains visible and shows a generic service-unavailable message. See [docs/dashboard.md](docs/dashboard.md) for page behavior and supported result retrieval.

## Production-mode local operation

Build the React client, apply Prisma migrations, then start Express in production mode with `NODE_ENV=production` and `LIMITSCOPE_ACCESS_MODE=local-only`. Express serves the built client and API on the same loopback origin. It rejects non-loopback host bindings. Authentication is enabled locally as well; email delivery uses a captured mock transport when SMTP is not configured.

```sh
npm run build
NODE_ENV=production LIMITSCOPE_ACCESS_MODE=local-only npx prisma migrate deploy
NODE_ENV=production LIMITSCOPE_ACCESS_MODE=local-only npm start
```

## Hosted deployment

Hosted mode requires `LIMITSCOPE_ACCESS_MODE=hosted`, an exact HTTPS
`APP_ORIGIN` (no path or trailing slash), and complete SMTP settings:
`SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, and
`EMAIL_FROM`. Startup rejects missing or malformed values. Email links are built
from `APP_ORIGIN`; there is no localhost or `VERCEL_URL` fallback.

`DATABASE_URL` is the pooled runtime URL and `DIRECT_URL` is the direct Prisma
migration/status URL. Use `sslmode=verify-full` for Neon examples. Apply and
verify migrations before promoting a deployment:

```sh
npx prisma migrate deploy
npx prisma migrate status
```

Set `APP_ORIGIN` for each preview/custom domain you actually use; preview
hostnames are not inferred automatically. The general API limiter and
concurrency gate remain per-instance, so put global abuse limits at the platform
edge. See [docs/security-and-operations.md](docs/security-and-operations.md)
before operating a remote deployment.

## Project structure

- `src/simulation/clock.js` — deterministic virtual time
- `src/simulation/limiters/` — the five isolated limiter implementations and factory
- `src/simulation/reference-models/` — independent implementations used to check limiter decisions
- `src/simulation/trace-generation.js` — bounded workload generation, trace validation, and separate ground-truth access
- `src/simulation/inference.js` — bounded finite-grid scoring using only observable trace data
- `src/simulation/experiment-selection.js` — bounded follow-up schedules scored by candidate separation
- `src/simulation/benchmark.js` — seeded inference benchmark and metric summaries
- `src/simulation/run-benchmarks.js` — JSON stdout and readable stderr benchmark command
- `src/server/` — loopback runtime config, request guards, Express app, versioned routes, validation, and safe JSON errors
- `src/db/` — bounded PostgreSQL pool, repositories, transactions, and readiness checks
- `prisma/schema.prisma` and `prisma/migrations/` — authoritative Prisma schema and migration history (`_prisma_migrations`)
- `src/client/src/` — React workspaces, reusable trace/search components, API client, and responsive styles
- `src/server/observations.js` — bounded CSV/JSON normalization for authorized API observations; registered URLs are never contacted
- `vite.config.js` — Vite development proxy, frontend build, and Vitest setup
- `tests/frontend/` — dashboard interaction and API payload tests
- `docs/dashboard.md` — frontend data flow, available history, and limitations
- `docs/api.md` — API schemas, limits, configuration, and local operation
- `docs/architecture.md` — module boundaries and phase plan
- `docs/rate-limiter-models.md` — parameters, algorithms, and boundary semantics
- `docs/trace-generation.md` — trace schema, workload schedules, noise, and resource limits
- `docs/safety.md` — safety requirements and enforcement status
- `tests/` — Node.js built-in test runner tests
- `.github/workflows/ci.yml` — Node.js 22/24 matrix, PostgreSQL 16, Prisma validate/deploy/status, fresh-database migration proof, audit, lint, frontend build, and benchmark smoke run
- `.vercelignore` — excludes local env files and private key material from Vercel uploads

See [docs/rate-limiter-models.md](docs/rate-limiter-models.md) for the public simulation interface and model details.

See [docs/inference.md](docs/inference.md) for candidate search, scoring, ambiguity semantics, and inference limits.

See [docs/experiment-selection.md](docs/experiment-selection.md) for experiment scoring, benchmark methodology, and metric definitions. Run `npm run --silent benchmark` to emit reproducible machine-readable benchmark results and a readable summary.

See [docs/security-and-operations.md](docs/security-and-operations.md) for access modes, rate limits, storage caps, Prisma migrations/readiness, hosted email, PostgreSQL roles, ownership backfill options, retention guidance, backup/recovery, and known operational limits.

The API observations workspace stores local API profiles and imports user-provided CSV/JSON observations. Base URLs are descriptive metadata only. See [docs/api-observations.md](docs/api-observations.md) for accepted formats, routes, limits, and privacy behavior.

## Development phases

See [docs/architecture.md](docs/architecture.md). Work on each phase begins only after explicit authorization.
