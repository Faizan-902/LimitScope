# LimitScope

**Explore how API rate limits behave, compare plausible algorithms, and test client pacing in simulation.**

LimitScope is a simulation-first rate-limit analysis project for developers who need to understand throttling from observable request outcomes. It replays a trace against a finite set of candidate algorithms and parameters, shows which candidates fit, and makes uncertainty visible when more than one explanation produces the same observations.

## Start here

Try the [live dashboard](https://limitscope-staging.vercel.app) or follow the [local setup](#quick-start). For a first experiment, simulate a burst of six requests against a fixed window that allows five. Compare that trace with a sliding log at the same limit. Both models reject the sixth request. What could distinguish them?

- Read the [requirements](docs/REQUIREMENTS.md) and [roadmap](docs/ROADMAP.md) for the demonstration and its acceptance criteria.
- Explore the [architecture](docs/architecture.md), [technology choices](docs/TECH_STACK.md) and [decision log](docs/DECISIONS.md).
- For development, see [engineering practices](docs/BEST_PRACTICES.md), [project context](AI_CONTEXT.md), [assistant guidance](AGENTS.md) and [progress](docs/PROGRESS.md).

## Project status

The public deployment serves the dashboard and API. Email verification and password recovery still need a successful SMTP check. Hosted active inspection is disabled. See the [production-readiness audit](docs/audits/production-readiness-audit.md) for earlier findings and the [progress log](docs/PROGRESS.md) for release updates.

## Why LimitScope?

An API may say “100 requests per minute” without explaining whether it counts requests in fixed windows, rolling windows, or a bucket that gradually refills. Those choices affect how a client should handle bursts and retries. LimitScope lets you explore the possibilities with controlled virtual workloads and observations you are authorized to use.

For example, if a trace contains a burst followed by a pause, several rate-limiter configurations may fit the same accepted and rejected requests. LimitScope reports all tied-best candidates and can rank simulated follow-up schedules by how well their predicted outcomes separate those candidates. The result is evidence to investigate—not proof of the provider's implementation.

## What it can do

- **Simulate five models:** fixed window, sliding log, sliding counter, token bucket, and leaky bucket, using a deterministic virtual clock.
- **Generate and import traces:** create bounded virtual workloads or import authorized CSV/JSON request observations. Passive imports do not contact the registered API.
- **Compare candidates:** replay observations across a caller-defined parameter grid and rank candidates by agreement with the observed outcomes.
- **Explain ambiguity:** show tied models, tied parameter configurations, and candidates with identical prediction sequences.
- **Select simulated experiments:** compare bounded follow-up schedules by the candidate pairs they may distinguish. This step sends no network traffic.
- **Explore client policies:** generate pacing and cooldown suggestions and compare a paced workload with an unpaced workload in virtual time. These are simulation results, not guarantees about a provider's limiter.
- **Inspect an authorized API optionally:** send a bounded one-shot request or controlled observation run only when explicitly enabled and acknowledged. This feature is disabled by default, including an additional hosted-mode gate; see the audit before use.
- **Use a web dashboard:** React workspaces connect to an Express API backed by PostgreSQL, with account and profile support.

## How the analysis works

1. **Choose evidence.** Generate a simulation trace or import request timestamps and accepted/rejected outcomes.
2. **Define a search space.** Select models and finite parameter values to compare.
3. **Run inference.** Each candidate replays the observed timestamps. Its fit score is the fraction of decisions matching the trace.
4. **Review uncertainty.** A tie can mean the available observations do not distinguish candidates; a unique result is unique only within the supplied grid.
5. **Explore next steps.** Rank simulated follow-up schedules or compare a proposed pacing interval in the policy simulator.

The fit score is a **heuristic, not a probability or guarantee**. A parameter absent from the search grid cannot be recovered. Noise, shared quotas, changing provider behavior, and insufficient observations can all affect results. See [inference](docs/inference.md) and [experiment selection](docs/experiment-selection.md) for the exact method and limits.

## Quick start

### Prerequisites

- Node.js **22.13 or later in the 22.x line**, or **24 or later**
- npm
- PostgreSQL 16 or later

### 1. Install and configure

```sh
git clone https://github.com/Faizan-902/LimitScope.git
cd LimitScope
npm ci
cp .env.example .env
```

Create a local PostgreSQL database and role, then edit `.env` and set `DATABASE_URL` and `DIRECT_URL` to that database. The example file contains placeholders; do not commit real credentials.

### 2. Set up the database and start the API

```sh
npx prisma generate
npx prisma migrate deploy
npx prisma migrate status
npm start
```

The API listens on `127.0.0.1:3000` by default. Local-only mode rejects non-loopback bindings. Startup checks database availability and required Prisma migrations.

### 3. Start the dashboard

In a second terminal:

```sh
npm run dev
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). Do not open `src/client/index.html` as a file; Vite must serve it. Vite proxies `/api` requests to the local API. The browser does not connect directly to PostgreSQL.

### Try a simulation

Sign in, open **Simulation**, choose a model and workload, then select **Generate trace**. Open **Inference** to compare that trace against candidate models. You can also register a profile and import existing observations through **API observations**. Analysis records, profiles, and imports require an account and are scoped to that account.

The response contains a saved run ID, its configuration, and an observable trace. For request and response schemas, see the [API documentation](docs/api.md).

## Safety and scope

Use observations and active inspection only for systems you are authorized to test. Simulations and experiment selection run without contacting a target. Active inspection is a separate opt-in workflow, disabled by default; hosted mode requires a second explicit enablement flag. The implementation applies request budgets and destination checks, and its deployed behavior still needs staging verification.

Hosted mode requires an exact HTTPS `APP_ORIGIN` (or a validated Vercel Preview URL), PostgreSQL and SMTP configuration. General and authentication request-rate windows use shared PostgreSQL counters; the simultaneous expensive-operation cap remains per instance. Review [security and operations](docs/security-and-operations.md) and the [audit](docs/audits/production-readiness-audit.md) before any remote deployment.

## Development and verification

```sh
npm test
npm run test:integration
node --test tests/review/*.test.js
npm run test:e2e
npm run test:frontend
npm run lint
npm run build
npm audit --audit-level=high
npm run benchmark
```

For the full verification sequence, set `DATABASE_URL`, `DIRECT_URL` and `LIMITSCOPE_TEST_DATABASE_URL` in the shell to the same **disposable test database** before running any commands. They skip when `LIMITSCOPE_TEST_DATABASE_URL` is unset and never fall back to `DATABASE_URL`. Apply migrations to the test database first:

```sh
DATABASE_URL='postgresql://…/limitscope_test' \
DIRECT_URL='postgresql://…/limitscope_test' \
npx prisma migrate deploy
LIMITSCOPE_TEST_DATABASE_URL='postgresql://…/limitscope_test' npm test
LIMITSCOPE_TEST_DATABASE_URL='postgresql://…/limitscope_test' npm run test:integration
```

Set both `DATABASE_URL` and `DIRECT_URL` for Prisma migrations. They may otherwise point to a different database from `.env`. The E2E suite uses local mocks and does not contact registered API targets.

The benchmark uses 11 fixed synthetic trials and reports ambiguity as well as whether the true model appears among tied-best candidates. Its results describe those fixtures, not accuracy across real-world APIs. See [benchmark methodology](docs/experiment-selection.md#reproducible-benchmark).

## Architecture

```text
React dashboard → Express API → simulation / inference / experiment selection
                         ↘ PostgreSQL via Prisma
```

Development began with Phase 0 project foundations; the [architecture notes](docs/architecture.md) describe the subsequent phases. The simulation core is independent of the web server, database, and network. Prisma migrations in `prisma/migrations/` are authoritative.

| Location | Responsibility |
| --- | --- |
| `src/simulation/` | Virtual clock, limiter models, traces, inference, experiments, benchmarks, and policy simulation |
| `src/server/` | API, validation, authentication, observation imports, and optional inspection guards |
| `src/db/`, `prisma/` | Persistence, repositories, schema, and migrations |
| `src/client/` | React dashboard and API client |
| `tests/` | Backend, frontend, and database integration tests |
| `docs/` | Detailed behavior, operations, and production-readiness audit |

Explore the [model semantics](docs/rate-limiter-models.md), [trace format](docs/trace-generation.md), [dashboard guide](docs/dashboard.md), and [architecture notes](docs/architecture.md).

## License

MIT License. Copyright © 2026 Mohd Faizan Khan. See [LICENSE](LICENSE).
