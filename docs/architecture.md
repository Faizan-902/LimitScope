# Architecture and data

## User journey

A signed-in developer generates a virtual trace or imports authorized observations, ranks candidate models and reviews ties. They can test another schedule in simulation and revisit saved results in History.

## Request path

1. The inference screen submits a trace and a candidate grid to `POST /api/v1/inference`.
2. Express checks the session, CSRF token and input. The simulation core bounds the work before replaying each candidate.
3. The repository enforces the account quota and saves the result under the signed-in user. Concurrent creates share a transaction lock for the quota check and insert.
4. The client displays the ranking and tied candidates. Correct invalid inputs before retrying. After a lost response, check History before repeating the write.

## Data model

| Entity | Primary key | Reference | Rule |
| --- | --- | --- | --- |
| User | id | — | Unique email |
| Session | id | userId → User | One user may have multiple sessions |
| ApiProfile | id | userId → User | New profiles require an owner |
| ApiObservationImport | id | profileId → ApiProfile | Deleting the profile removes its imports |
| InferenceRun | id | userId → User | Reads and deletes check ownership |

See the [Prisma schema](../prisma/schema.prisma) and [repository operations](../src/db/repositories.js) for the full model.

## Current state

Phase 0 established repository conventions, test and lint commands, and initial safety boundaries. Phase 1 adds the deterministic virtual clock and five rate-limiter algorithms under `src/simulation/`. Phase 2 adds bounded workloads and a separate reference-model package. Phase 3 adds finite-grid inference based on observable traces. Phase 4 adds bounded experiment selection and a small fixed-seed benchmark. Phase 5 adds an Express API and PostgreSQL persistence. Phase 6 adds a React client under `src/client/`; it calls the API and has no direct database access. The simulation code has no Express, PostgreSQL, frontend, or network dependencies.

## Planned boundaries

| Area | Planned responsibility | Planned dependency direction |
| --- | --- | --- |
| Simulation core | Virtual clock, limiter models, and deterministic traces | Pure JavaScript; no network, persistence, or UI imports |
| Reference models | Independent implementations for checking model behavior | Consumes inputs and produces outputs; isolated from production model internals |
| Inference | Compare generated observations and identify ambiguity | Depends on model interfaces and traces, not Express or React |
| Experiment selection | Rank predefined experiments by their ability to separate candidates | Depends on inference and simulation interfaces |
| API | Validate requests and coordinate bounded simulation jobs | Express calls application modules; simulation core remains transport-agnostic |
| Persistence | Store durable application data when required | PostgreSQL access stays behind a persistence module |
| Client | Present simulations, comparisons, and explanations | React consumes API contracts; it does not implement domain algorithms |

## Planned execution flow

The eventual flow is a validated, bounded request to an application service, which invokes deterministic simulation and inference modules. The API may persist permitted results, then returns structured observations for the client. The simulation core must remain independent of network access so it can be tested and reasoned about in isolation.

## Phase 1 implementation

`VirtualClock` is a standalone deterministic clock. Limiter classes accept timestamps explicitly through `process(timestampMs)` and share validation and decision metadata in `BaseLimiter`. `createLimiter(model, parameters)` is the common factory. Each limiter owns its state; no model uses real-time timers or the system clock. See `docs/rate-limiter-models.md` for precise behavior.

## Phase 2 implementation

`generateTrace(options)` creates workload timestamps, runs the selected production limiter with the virtual clock, and returns observations plus non-secret workload/noise metadata. The trace schema omits the selected model, limiter parameters, and uncorrupted outcomes. `generateGroundTruth(options)` is a separate explicit call that returns that hidden configuration and its uncorrupted decisions for evaluation. The five reference implementations live in `src/simulation/reference-models/`; they share only reference-local validation and timestamp handling, and import no production limiter code. See `docs/trace-generation.md` for the trace schema and limits.

## Phase 3 implementation

`inferTrace({ trace, searchSpace, limits })` validates an observable trace, enumerates only caller-supplied finite parameter grids, and replays each candidate through `createLimiter`. It reports a heuristic fit score, all tied best candidates, and separate model, parameter, and observational-equivalence ambiguity evidence. It does not import or call `generateGroundTruth`. Search is bounded before evaluation; see `docs/inference.md`.

## Phase 4 implementation

`selectExperiment({ trace, searchSpace | inferenceResult, options })` simulates finite burst, steady, and candidate-boundary schedules by replaying the observed history through production limiters. It ranks schedules by the fraction of unordered candidate pairs with different predicted outcome sequences. It reports when no schedule separates the plausible candidates. `runBenchmarks()` separately generates observable traces and ground-truth labels; only the trace and fixed candidate grid are passed to `inferTrace`. See `docs/experiment-selection.md`.

## Phase 5 implementation

`src/server/app.js` builds an injectable Express application. Versioned route handlers validate bounded JSON requests and call existing simulation, inference, experiment-selection, and benchmark functions. `src/db/repositories.js` contains parameterized PostgreSQL operations; `prisma/migrations/` is the authoritative schema history, and readiness checks `_prisma_migrations`. The server binds to loopback by default and closes its HTTP server and pool on shutdown. See `docs/api.md` for contracts and operational limits.

## Phase 6 implementation

The Vite app in `src/client/` keeps transport in `api/client.js`, model labels and trace normalization in `data/models.js`, shared form/result components in `components/`, and the five navigation views in `pages/`. `App.jsx` owns the most recent simulation, inference, experiment, and benchmark results so they remain available while navigating. Simulation and inference/experiment computation stays on the server. Vite proxies `/api` to Express on port 3000 for local development; the production build is static output in `dist/client`. Benchmark summaries use the API history route. Other run types are retrievable by ID, so the dashboard offers an ID lookup instead of implying a full run-history API. See `docs/dashboard.md`.

## Phase 7 implementation

`src/server/config.js` rejects non-loopback bindings in local mode and restricts accepted browser origins to exact configured origins. `src/server/security.js` adds bounded per-peer request limits, stricter limits for expensive operations, a process-local concurrency cap, and Origin checks. Express serves the production React build on the same origin after API routes. `/health` reports liveness and `/ready` checks PostgreSQL plus the complete required Prisma migration set before accepting traffic. PostgreSQL write transactions cap persisted rows per result table without deleting existing records; capacity exhaustion fails closed. Local-only mode remains the default and rejects non-loopback bindings. Hosted mode (`LIMITSCOPE_ACCESS_MODE=hosted`) requires an exact HTTPS `APP_ORIGIN` and complete SMTP settings at startup, adds authentication, `__Host-` cookies, trusted-proxy handling, and durable shared authentication and general API rate-limit windows. The simultaneous expensive-operation cap remains per-instance. See `docs/security-and-operations.md`.

## Phase 8 implementation

Phase 8 elevates LimitScope into a full API Rate-Limit Intelligence & Client Policy Advisor platform:
- **Persistence Layer**: Prisma ORM (`prisma/schema.prisma`) is the database access layer. The seven migrations from `001_create_run_records` through `007_schema_alignment` are recorded in `_prisma_migrations`. SQL locks guard storage caps and retention queries use dedicated indexes. User-owned records are scoped by account. Deleting an account removes its profiles, snapshots, and policies. Legacy ownerless analysis rows remain inaccessible through the API.
- **Authentication & Security**: Argon2id password hashing (`@node-rs/argon2`), secure server-managed sessions with cryptographic token hashing, HttpOnly SameSite cookies, CSRF tokens, Google OAuth 2.0 OpenID Connect verification (`google-auth-library`), complete hosted SMTP validation, public-origin-based email links, and per-action authentication rate limits. Email delivery failures are generic for resend/forgot flows and recoverable for signup.
- **SSRF & Anti-DDoS Network Guard**: Outbound requests are strictly HTTPS only, with pre-connect DNS resolution and blocking of private (RFC 1918, RFC 4193), loopback (`127.0.0.0/8`, `::1`), link-local (`169.254.0.0/16`, `fe80::/10`), and cloud metadata (`169.254.169.254`, `metadata.google.internal`) IPs. TCP/TLS connections are pinned to the resolved IP to prevent DNS rebinding attacks.
- **Outbound Budget Guard**: Enforces persistent request budgets per profile and host (30/hour, 100/day) and globally (60/hour, 200/day), with durable leases for at most one active outbound job and observation run.
- **Client Policy Advisor**: Derives evidence-based conservative client pacing intervals, cooldown delays, safe request budgets, and concurrency caps based on inferred algorithm fit scores. Exports machine-readable JSON, Markdown audit reports, and ready-to-run JavaScript client middleware snippets.
- **Policy Simulator**: Discrete-event virtual clock benchmark comparing naive burst client workloads against the recommended client policy to measure 429 rejection reduction.
- **Optional API Comparison**: Enables side-by-side inspection, telemetry, and policy comparisons between any two registered APIs.
- **Frontend Architecture**: Redesigned UI with dedicated workspaces for Inspect API, Policy Advisor, Comparison, History, and Account, using the brand design tokens (Warm Ivory `#F6F3EC`, Ink Black `#20201E`, Cobalt `#3957E8`, Persimmon `#F16B50`, Lavender `#C8BDF5`).

## Phase boundaries

0. Repository foundation and project setup
1. Virtual clock and five rate-limiter models
2. Independent reference models and trace generation
3. Inference engine and ambiguity detection (implemented)
4. Experiment selection and benchmark (implemented)
5. Express API and PostgreSQL (implemented)
6. React dashboard (implemented)
7. Security hardening, release readiness, and documentation (implemented; local-only and hosted modes)
8. API Intelligence, Auth, SSRF & Anti-DDoS Guardrails, Policy Advisor & Simulation (implemented)

No later phase is started without explicit authorization.
