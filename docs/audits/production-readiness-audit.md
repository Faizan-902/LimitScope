# LimitScope production-readiness audit

Audit date: 2026-11-15. **File inspection complete; production sign-off not established.** All 142 in-scope files have been inspected, subject to the exclusions and verification limitations below. Passing tests do not prove production readiness. Severity: P0 critical incident; P1 release blocker for the relevant deployment/feature; P2 material defect or operational gap; P3 lower-priority maintenance. No P0 was established.

## Scope and method

Git status was checked first: project files were untracked. No application source or configuration was changed by this audit. Inventory includes project-owned source, assets, tests, docs, configuration, migrations and lockfile, including hidden project files. Excluded: `.git/`, all `node_modules/`, `dist/`, `.vercel/`, generated caches, `.DS_Store`, and local `.env`/`.env.save` files containing potentially sensitive environment data. Environment configuration is assessed from `.env.example` and code only; actual deployed values were not inspected. This report is excluded from its own input inventory.

Coverage labels: **reviewed** means the file was read as a whole for this review, not that it is defect-free (the machine-generated lockfile was fully parsed and its entries checked as metadata); **partial** means selected paths, lines, or documentation were inspected, not a complete review; **pending** means inventoried but not substantively inspected. A passing test or executable check does not change a pending file to reviewed. Findings below are limited to inspected evidence. File-level status and measured counts follow at the end.

## Architecture and trust boundaries

The React client calls the Express versioned API; application routes dispatch bounded deterministic limiter/trace/inference/experiment operations, and repositories persist results to PostgreSQL. API profiles and imports are associated with users, while the simulation/inference/experiment tables lack a user field (`prisma/schema.prisma:182-215`). Optional inspection uses DNS validation, pinned HTTPS connections, database budget counters and leases; it is off unless explicitly enabled (`src/server/inspection/inspector.js:5-16`). Local mode and hosted mode have different network and authentication configuration; preserve loopback restrictions in local mode. Inference scores fit across a caller-defined finite grid and explicitly returns ties (`src/simulation/inference.js:116-201`); results are not probabilities.

## Findings

### High — P1

1. **Active observation can violate minimum pacing** — verified code path, no external requests sent. `src/server/routes/v1.js:183-203` accepts `interArrivalMs` without schema validation; `src/server/inspection/inspector.js:135-153` uses `Math.max(2000, Number(value))` then `setTimeout`. Non-numeric input becomes NaN; values exceeding 2,147,483,647 also reach Node's timer. Node normalizes both to 1 ms ([Node 24 timer documentation](https://nodejs.org/download/release/v24.12.0/docs/api/timers.html#settimeoutcallback-delay-args)). If active inspection is enabled, this can send requests faster than the promised safety interval. Validate finite, bounded integer count and interval before reserving budget; require explicit boolean authorization. Test invalid and overflow inputs.
2. **Distributed inspection lease expires during work and lacks ownership fencing** — verified implementation, cross-instance failure scenario inferred from code. `src/server/inspection/budget-guard.js:117-162` uses a 30-second lease without renewal; runs may exceed it (`inspector.js:150-159`). `src/db/repositories.js:819-895` permits reacquisition after expiry and releases by key without an owner token. An older operation can overlap and clear a newer holder's lease. Use owner tokens, conditional release, renewal and expiry/failure tests before enabling hosted inspection.
3. **Outbound timeout leaves promise unsettled** — verified control flow. In `src/server/inspection/network-guard.js:195-205`, the timer sets `resolved = true` and destroys the request without rejecting; the error handler then exits. A stalled request can leave the caller and outbound slot waiting indefinitely. Settle the promise exactly once on timeout, abort, response error and close; test with a local fake transport.
4. **Mapped IPv6 blocklist gap** — reproduced `isDisallowedIp('::ffff:7f00:1') === false` using the exported function. `src/server/inspection/network-guard.js:35-54` checks mapped IPv4 only in dotted notation; this representation maps loopback. The actual reachability of a private service via DNS/TLS in a given deployment was not tested, so this is a confirmed classification defect and potential SSRF route, not a demonstrated end-to-end compromise. Normalize all address forms, reject non-public ranges, and add mapped/expanded IPv6 cases. Existing `tests/inspection-security.test.js:18-49` tests dotted mapped forms only.
5. **Analysis records have no user ownership or access check** — verified code. `src/server/routes/v1.js:342-459` creates and retrieves simulations, inference, experiments and benchmarks without `requireUser`; `src/server/auth/middleware.js:32-60` allows unauthenticated requests until a route explicitly requires authentication. `prisma/schema.prisma:182-225` has no user association for those records. A party obtaining an ID can retrieve the result, and anonymous callers can write persistent records. Require authentication and ownership if hosted analyses are private, including authorization on every retrieval; provide an explicit separate anonymous mode only if intentionally designed.
6. **Shared storage capacity can be exhausted by anonymous callers** — verified code and bounded failure mode. The routes above persist data, and `src/db/repositories.js:5-15,59-65` imposes global row caps without owner quotas. Once a table fills, further writes fail for everyone. Add per-user quotas and retention in addition to a global safeguard; cover cross-user exhaustion.
7. **Bucket pacing uses burst capacity as sustained throughput** — reproduced `generateClientPolicy` for token bucket capacity 10 and refill 1/s: interval 125 ms. `src/simulation/client-policy.js:32-51` computes `windowMs = 1000 / refillRate` then divides by 85% of capacity. That suggests approximately eight requests/s against one token/s replenishment. The leaky bucket follows the analogous calculation. Derive steady interval from refill/leak rate, distinguish burst capacity, and verify with independent boundary cases and policy simulation.
8. **Policy inference is ignored by the UI flow; API lacks evidence association** — `src/client/src/pages/InferencePage.jsx:72-74` stores the API response wrapper, while `src/client/src/pages/PolicyAdvisorPage.jsx:23-30` submits that wrapper as `inferenceResult`; `src/simulation/client-policy.js:18` reads `inferenceResult.bestCandidates` rather than `inferenceResult.result.bestCandidates`. The normal UI thus falls back to generic or header-derived recommendations despite having inference. Separately, `src/server/routes/v1.js:217-230` accepts a raw client-supplied inference with no stored profile/trace association, so API callers can apply unrelated evidence. Submit the actual result and bind it to the chosen profile and trace; cover the full UI-to-policy flow.
9. **Exported helper does not enforce its advertised cooldown or queue bound** — verified source. `src/simulation/client-policy.js:95-107,241-295` advertises a bounded queue and exponential jitter but the snippet pushes without a queue bound, retries with a fixed delay, and runs `_processQueue()` in `finally` immediately after a 429. Other queued requests can proceed during the cooldown. Implement and test a shared cooldown, capped queue, Retry-After parsing, jitter and safe retry semantics, or label/remove the snippet until implemented.

19. **Hosted SMTP may permit plaintext transport** — configuration reproduced locally without connecting to SMTP: hosted `SMTP_PORT=2525` and `SMTP_SECURE=false` yield `secure: false, requireTLS: false` (`src/server/config.js:76-94`; `src/server/auth/email.js:17-29`). This permits opportunistic rather than required STARTTLS; an SMTP endpoint without STARTTLS may receive auth or email contents without encryption. Require implicit TLS or STARTTLS for hosted SMTP regardless of port, and test both provider configurations.

21. **Password-reset token can be used concurrently** — reproduced by sending two simultaneous localhost requests to `createApp` with a shared in-memory repository; both returned 200 and performed a password update. `src/server/routes/auth.js:548-576` reads a token, hashes a new password, updates the account, revokes sessions and deletes the token as separate operations; `src/db/repositories.js:458-465,534-541,590-606` does not atomically consume it. A copied reset link can race its legitimate user, and failure between steps can leave a changed password with sessions still active. Consume an unexpired token once, update the password and revoke sessions in one transaction; add concurrent and fault-injection tests against PostgreSQL.

24. **Sign-out failure is hidden and user data remains in memory** — `src/client/src/App.jsx:83-94,154-164` ignores sign-out errors, sets the user to null, and reloads profiles even though the cookie may still be valid. The same handler leaves imported traces and prior inference/simulation results in application state, allowing a subsequent user of the same tab to see those results. Report failed sign-out, and clear user-scoped state on successful logout and account changes.

26. **Profile switching can reuse authorization for a different target** — `src/client/src/pages/InspectPage.jsx:25-45,47-52,62-81,132-140` changes `selectedId` while the old profile, snapshot and `authAck` remain until the new fetch finishes. The action buttons at lines 179–184 and 270–276 do not disable on `loading`, and callbacks submit `authAck: true` for the new ID. With inspection enabled, a user can click while seeing the old endpoint and confirmation but send to the new one. Clear the acknowledgement and prior data immediately on selection, disable actions until matching data is loaded, and ignore stale responses; add a delayed-fetch interaction test.

### Medium — P2

10. **Parameter ambiguity is missed** — `src/simulation/client-policy.js:18-20` checks `ambiguity.bestCandidates`, whereas `src/simulation/inference.js:178-199` places `bestCandidates` at top level and reports parameter ambiguity separately. Multiple tied parameters for one model can be presented as unique; the first candidate drives recommendations. Evaluate all plausible candidates and avoid unsupported certainty. The existing ambiguous policy test only asserts the cross-model warning (`tests/client-policy.test.js:57-76`).
11. **Non-throttling errors become rejection evidence** — `src/server/inspection/inspector.js:165-180` treats every non-2xx response as a limiter rejection, including 404 and 500. This can mislead inference; use explicit mapping and preserve indeterminate responses separately.
12. **Numeric CSV timestamps fail** — reproduced with `timestamp,status\n0,200\n100,429`: `normalizeImport` throws. `src/server/observations.js:7-25,28-33` parses CSV cells as strings but only accepts numeric milliseconds when already a number. Strictly parse numeric strings and test CSV and JSON consistently.
13. **Policy regressions are concealed** — `src/simulation/policy-simulator.js:86-88` clamps negative rejection differences to zero. Report signed changes and label regressions; test paced workloads that perform worse.
14. **Operational diagnostics insufficient for failures** — `src/server/app.js:117-138` suppresses internal detail from clients appropriately, but logs only a fixed message on unexpected errors, with no correlation or diagnostic context. Add redacted structured events and bounded request/error/latency measurements. Deployment-level monitoring was not independently inspected.
15. **General abuse controls are instance-local** — `src/server/security.js:1-90` maintains in-memory counters and concurrency; `docs/security-and-operations.md:34` explicitly requires edge controls for hosted use. The repository evidence does not establish those controls exist in a deployment. Verify and test edge enforcement, or use a shared store before exposing the service publicly.

17. **Experiment selection can reject a valid, small plausible set** — reproduced without network access. `src/simulation/experiment-selection.js:166-198,260-287` generates and caps schedules for every input candidate before ranking and filtering. A trace at 0, 1 and 2 ms from a fixed window with limit 1/window 1 ms and 20 window candidates (1–20 ms) has one best candidate, yet default selection fails with “Generated 22 schedules; limit is 20”. Rank candidates within the existing work budget before generating their follow-up schedules, and add this regression case.
18. **Hosted observation duration exceeds configured function limit** — verified configuration and control flow. `vercel.json:7-9` sets a 15-second function duration; `src/server/inspection/inspector.js:150-159` waits at least two seconds between up to 25 requests, in addition to network latency. With hosted inspection explicitly enabled, schedules of nine or more successful requests necessarily exceed 15 seconds and can terminate before results are saved (`inspector.js:230-244`). Keep the feature disabled until its execution model and lease lifetime support bounded completion; test the deployed configuration.

20. **Empty observation run cannot be saved** — code/schema mismatch: the observation loop catches a first-request failure, leaves `observations` empty, then unconditionally persists it (`src/server/inspection/inspector.js:150-163,210-244`); `prisma/migrations/002_api_observations/migration.sql:12-19` requires `observation_count BETWEEN 1 AND 2000`. Instead of returning the actual stop reason, this path hits a database failure. Return a structured failure without saving an empty import, or explicitly support and test empty-run records.

22. **Idle session expiration uses creation time** — reproduced with a session created 25 hours ago and expiring six days later: `validateSession` rejects it. `src/server/auth/session.js:135-141` labels `createdAt` as last activity, and `src/db/repositories.js:495-518` never updates an activity timestamp. Even continuously active users are logged out after 24 hours although absolute expiry is seven days. Track and update a real last-activity value with appropriate write throttling, or explicitly document a 24-hour absolute lifetime.
23. **User storage cap is declared but never enforced** — `src/db/repositories.js:5-15` declares a 5,000-user limit, while `createUser` at lines 425–439 performs an unbounded insert, unlike the bounded record creation paths. Repeated signup can grow the table beyond the advertised protection. Apply a transactional bound or remove the misleading cap and provide another explicit capacity control; test concurrent signups near the threshold.

25. **Reloaded policies lack fields expected by the UI** — `src/db/repositories.js:904-935` stores recommendations, `exportJson`, and Markdown but not `clientCodeSnippet` or root `leadingModel`. `src/server/routes/v1.js:244-252` returns that database record, while `src/client/src/pages/PolicyAdvisorPage.jsx:14-20,39-59` expects the original generated response. After reloading, copying the snippet does nothing; policy simulation defaults to fixed-window even when saved parameters belong to another model. Return a consistent policy representation or reconstruct derived fields and add reload tests.

27. **Email tokens remain in the browser URL after use** — `src/client/src/pages/AuthPage.jsx:21-29,101-119` reads reset/verification tokens from the query but does not remove them; `src/client/src/App.jsx:48-61` preserves other query parameters during navigation. Tokens can remain in browser history, copied URLs and same-origin request referrers until expiry or consumption. Remove the token and mode from the URL with `replaceState` immediately after reading them, then retain the token only in memory; test navigation and refresh behavior.
28. **Import confirmation may save data different from its preview** — `src/client/src/pages/ApiObservationsPage.jsx:32-35,110-126,210-226` shows a preview but keeps mapping/format fields editable and regenerates the request at confirmation. Editing a mapping or switching profiles after preview can therefore save a different interpretation than the one displayed. Invalidate the preview whenever relevant input or profile changes, or persist an immutable preview request and ensure it still matches.
29. **Documented least-privilege role misses required DELETE** — `docs/security-and-operations.md:103-109` recommends only SELECT/INSERT/UPDATE, while `src/db/repositories.js:552-613` deletes verification and reset tokens and lines 337–346 delete profiles. Following the guidance can cause verification, reset or profile deletion operations to fail. Enumerate required table-specific privileges and verify the documented role against the complete authentication workflow in an isolated database.

### Low — P3

16. **Safety documentation conflicts with implementation** — `docs/safety.md:49-50` states profile/host/global hourly budgets of 5/10/30 and per-call acknowledgment; `src/server/inspection/budget-guard.js:3-11` implements 30/30/60, and `src/server/routes/v1.js:167-169,189-191` allows a saved acknowledgment. Agree on a policy and align documentation, UI, code and tests.

30. **API examples and passive-import description are stale** — `docs/api.md:59-65,81-83` uses request IDs such as `request-1`, but `src/simulation/trace-generation.js:348-354` requires zero-padded IDs such as `request-000001`, so the example inference and experiment calls fail validation. `docs/api-observations.md:3` also says the application never fetches registered URLs, whereas opt-in inspection does (`src/server/routes/v1.js:161-205`). Fix the examples and distinguish passive import from explicitly enabled inspection.

31. **A safety test asserts absence of indirect inspection without inspecting its dependency** — `tests/server.test.js:463-473` searches only three API files for `fetch`, `eval`, process spawning and direct URL fields, then names the test “API modules expose no external-target ... path.” `src/server/routes/v1.js:8,161-205` delegates to `src/server/inspection/inspector.js`, which does make outbound requests when enabled. The green assertion cannot establish the named property. Rename it to its actual scope and test the real inspection gates, destination validation and transport behavior explicitly.

## Verification

- Isolated temporary PostgreSQL 15.19 instance, loopback port 55439, separate database `limitscope_audit_test`; not the project's configured database. `prisma migrate deploy` applied all three migrations; `prisma migrate status` reported up to date. First attempt with an incomplete connection URL failed with a Prisma schema-engine error; adding an explicit local user and `sslmode=disable` succeeded. The temporary database server was stopped after testing. PostgreSQL 16, as used by CI, was not independently run.
- `npm test` against that database: **155 passed, 0 failed, 0 skipped**. The initial run without test DB passed 145 and skipped 10; the isolated run covered those previously skipped cases.
- `npm run test:integration` against the same disposable database: **1 passed, 0 failed, 0 skipped**.
- `npm run test:frontend -- --no-cache`: **38 passed across 6 files**; `npm run lint`: passed. Vite production build to `/tmp/limitscope-audit-build`: passed.
- `npm audit --audit-level=high --json`: zero reported vulnerabilities at audit time. This only covers known advisories and is not a supply-chain certification.
- Benchmark command completed: 11 synthetic trials, truth among tied-best models in all trials, 72.7% ambiguity. This is not evidence of real-world identification accuracy (`docs/inference.md`, `src/simulation/benchmark.js`).
- Concurrent local mock test: two requests using one reset token both returned 200; this does not substitute for a PostgreSQL race test. Session validation also rejected a 25-hour-old unexpired session (findings 21–22).
- Lockfile review: parsed all 350 package entries; no non-registry resolved URLs or missing integrity values among non-link entries. Five packages declare install scripts; `.npmrc` disables lifecycle scripts on install. This metadata inspection does not establish package trust. Stylesheet parsed successfully with 660 rules and 2,282 declarations; full browser accessibility remains unverified.
- Additional focused reproduction: a valid 20-candidate experiment with one best model fails the default schedule cap (finding 17); no target network traffic was sent.
- Not verified: production provider configuration, real deployment, PostgreSQL 16 matrix, accessibility against WCAG, load limits, recovery/restore, end-to-end external inspection, and all failure and lease races. No external targets were contacted for inspection.

## Recommended architecture and roadmap

1. **Critical:** no P0 confirmed. Keep optional active inspection disabled during remediation and do not expose hosted analysis as private until ownership is enforced.
2. **High:** enforce authenticated ownership and quotas; correct policy math/provenance/export; validate active observation input, normalize addresses, correctly settle timeouts and fence renewable distributed leases. Add targeted tests for each confirmed defect.
3. **Medium:** preserve indeterminate HTTP outcomes, fix CSV and simulator regression reporting, instrument redacted request/error/latency diagnostics, and verify shared edge controls. Exercise database concurrency, failure handling and isolated PostgreSQL 16 migrations.
4. **Low:** reconcile documentation and remove duplicated abstractions only after identifying active consumers. Keep the deterministic simulation core independent from network and storage; implement profile → observation → inference → policy provenance rather than adding unnecessary infrastructure.
5. Before release, perform end-to-end staging, accessibility and load checks; verify backup/restore, retention, operational alerts and rollback procedures. Maintain exact origin and loopback restrictions and authorized-only inspection.

## File-by-file inspection inventory


**Discovered: 142; reviewed: 142; partial: 0; pending: 0.** A reviewed status is not proof that a file is defect-free.

| File | Status |
| --- | --- |
| `.env.example` | reviewed |
| `.github/workflows/ci.yml` | reviewed |
| `.gitignore` | reviewed |
| `.npmrc` | reviewed |
| `.vercelignore` | reviewed |
| `README.md` | reviewed |
| `api/index.js` | reviewed |
| `docs/api-observations.md` | reviewed |
| `docs/api.md` | reviewed |
| `docs/architecture.md` | reviewed |
| `docs/dashboard.md` | reviewed |
| `docs/experiment-selection.md` | reviewed |
| `docs/inference.md` | reviewed |
| `docs/rate-limiter-models.md` | reviewed |
| `docs/safety.md` | reviewed |
| `docs/security-and-operations.md` | reviewed |
| `docs/superpowers/plans/2026-10-21-auth-security-hardening.md` | reviewed |
| `docs/trace-generation.md` | reviewed |
| `eslint.config.js` | reviewed |
| `package-lock.json` | reviewed |
| `package.json` | reviewed |
| `prisma/migrations/001_create_run_records/migration.sql` | reviewed |
| `prisma/migrations/002_api_observations/migration.sql` | reviewed |
| `prisma/migrations/003_auth_and_platform/migration.sql` | reviewed |
| `prisma/migrations/migration_lock.toml` | reviewed |
| `prisma/schema.prisma` | reviewed |
| `src/client/index.html` | reviewed |
| `src/client/public/limitscope-logo.svg` | reviewed |
| `src/client/public/limitscope-mark.svg` | reviewed |
| `src/client/src/App.jsx` | reviewed |
| `src/client/src/api/client.js` | reviewed |
| `src/client/src/components/BrandLogo.jsx` | reviewed |
| `src/client/src/components/Layout.jsx` | reviewed |
| `src/client/src/components/Notice.jsx` | reviewed |
| `src/client/src/components/RecordLookup.jsx` | reviewed |
| `src/client/src/components/SearchSpaceEditor.jsx` | reviewed |
| `src/client/src/components/TraceInput.jsx` | reviewed |
| `src/client/src/components/TracePanel.jsx` | reviewed |
| `src/client/src/data/models.js` | reviewed |
| `src/client/src/main.jsx` | reviewed |
| `src/client/src/pages/AccountPage.jsx` | reviewed |
| `src/client/src/pages/ApiObservationsPage.jsx` | reviewed |
| `src/client/src/pages/AuthPage.jsx` | reviewed |
| `src/client/src/pages/BenchmarksPage.jsx` | reviewed |
| `src/client/src/pages/ComparisonPage.jsx` | reviewed |
| `src/client/src/pages/ExperimentsPage.jsx` | reviewed |
| `src/client/src/pages/HistoryPage.jsx` | reviewed |
| `src/client/src/pages/InferencePage.jsx` | reviewed |
| `src/client/src/pages/InspectPage.jsx` | reviewed |
| `src/client/src/pages/OverviewPage.jsx` | reviewed |
| `src/client/src/pages/PolicyAdvisorPage.jsx` | reviewed |
| `src/client/src/pages/SimulationPage.jsx` | reviewed |
| `src/client/src/styles.css` | reviewed |
| `src/db/errors.js` | reviewed |
| `src/db/migrate.js` | reviewed |
| `src/db/migrations/001_create_run_records.sql` | reviewed |
| `src/db/migrations/002_api_observations.sql` | reviewed |
| `src/db/pool.js` | reviewed |
| `src/db/prisma.js` | reviewed |
| `src/db/readiness.js` | reviewed |
| `src/db/repositories.js` | reviewed |
| `src/db/run-migrations.js` | reviewed |
| `src/db/transaction.js` | reviewed |
| `src/server/app.js` | reviewed |
| `src/server/auth/email.js` | reviewed |
| `src/server/auth/google.js` | reviewed |
| `src/server/auth/middleware.js` | reviewed |
| `src/server/auth/password.js` | reviewed |
| `src/server/auth/rate-limit-store.js` | reviewed |
| `src/server/auth/session.js` | reviewed |
| `src/server/auth/tokens.js` | reviewed |
| `src/server/config.js` | reviewed |
| `src/server/errors.js` | reviewed |
| `src/server/index.js` | reviewed |
| `src/server/inspection/budget-guard.js` | reviewed |
| `src/server/inspection/inspector.js` | reviewed |
| `src/server/inspection/network-guard.js` | reviewed |
| `src/server/observations.js` | reviewed |
| `src/server/routes/auth.js` | reviewed |
| `src/server/routes/v1.js` | reviewed |
| `src/server/security.js` | reviewed |
| `src/server/validation.js` | reviewed |
| `src/simulation/benchmark.js` | reviewed |
| `src/simulation/client-policy.js` | reviewed |
| `src/simulation/clock.js` | reviewed |
| `src/simulation/experiment-selection.js` | reviewed |
| `src/simulation/index.js` | reviewed |
| `src/simulation/inference.js` | reviewed |
| `src/simulation/limiters/base-limiter.js` | reviewed |
| `src/simulation/limiters/fixed-window.js` | reviewed |
| `src/simulation/limiters/index.js` | reviewed |
| `src/simulation/limiters/leaky-bucket.js` | reviewed |
| `src/simulation/limiters/sliding-counter.js` | reviewed |
| `src/simulation/limiters/sliding-log.js` | reviewed |
| `src/simulation/limiters/token-bucket.js` | reviewed |
| `src/simulation/limiters/validation.js` | reviewed |
| `src/simulation/policy-simulator.js` | reviewed |
| `src/simulation/reference-models/base.js` | reviewed |
| `src/simulation/reference-models/fixed-window.js` | reviewed |
| `src/simulation/reference-models/index.js` | reviewed |
| `src/simulation/reference-models/leaky-bucket.js` | reviewed |
| `src/simulation/reference-models/sliding-counter.js` | reviewed |
| `src/simulation/reference-models/sliding-log.js` | reviewed |
| `src/simulation/reference-models/token-bucket.js` | reviewed |
| `src/simulation/reference-models/validation.js` | reviewed |
| `src/simulation/run-benchmarks.js` | reviewed |
| `src/simulation/trace-generation.js` | reviewed |
| `tests/auth.test.js` | reviewed |
| `tests/benchmark.test.js` | reviewed |
| `tests/ci.test.js` | reviewed |
| `tests/client-policy.test.js` | reviewed |
| `tests/config.test.js` | reviewed |
| `tests/data-isolation.test.js` | reviewed |
| `tests/db.test.js` | reviewed |
| `tests/email-config.test.js` | reviewed |
| `tests/experiment-selection.test.js` | reviewed |
| `tests/foundation.test.js` | reviewed |
| `tests/frontend/auth-email-links.test.jsx` | reviewed |
| `tests/frontend/csrf-cookie.test.jsx` | reviewed |
| `tests/frontend/dashboard.test.jsx` | reviewed |
| `tests/frontend/fixtures.js` | reviewed |
| `tests/frontend/google-auth.test.jsx` | reviewed |
| `tests/frontend/phase8.test.jsx` | reviewed |
| `tests/frontend/profile-registration.test.jsx` | reviewed |
| `tests/google-auth.test.js` | reviewed |
| `tests/inference.test.js` | reviewed |
| `tests/inspection-security.test.js` | reviewed |
| `tests/integration/postgres.test.js` | reviewed |
| `tests/migrations.test.js` | reviewed |
| `tests/prisma.test.js` | reviewed |
| `tests/readiness-database.test.js` | reviewed |
| `tests/request-budget-advanced.test.js` | reviewed |
| `tests/server.test.js` | reviewed |
| `tests/session-cookie.test.js` | reviewed |
| `tests/setup.js` | reviewed |
| `tests/simulation.test.js` | reviewed |
| `tests/support/test-database.js` | reviewed |
| `tests/test-database-safety.test.js` | reviewed |
| `tests/trace-generation.test.js` | reviewed |
| `tests/vercel-neon.test.js` | reviewed |
| `vercel.json` | reviewed |
| `vite.config.js` | reviewed |
