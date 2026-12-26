# LimitScope local review · 23 December 2026

At revision `87f9868` with the owner's working documentation, 484 existing tests and five new checks passed with zero skips. Two additional harnesses exercised the built UI and authenticated HTTP persistence. Passing checks coexist with the findings below. The staging observations supplied by the owner were background only. No hosted capacity, external delivery or release assurance follows from this run.

## Priorities

Paths are relative to the repository. **Local** means `tests/review/local.js`, **browser** means `tests/review/browser.js`. Local prints observations for known issues so that a later correction does not have to preserve an undesirable result. Severity reflects potential impact and reach. The first item is a code-review risk, with no outage demonstrated.

| Priority and severity | Finding and safe reproduction | Expected and observed | Affected files | Recommendation |
|---|---|---|---|---|
| 1 · High potential, static | CSV expansion before validation. In `normalizeImport`, use a header with timestamp, status and 62 distinct optional columns followed by 64 two-field rows. This 639-byte sample normalized 64 records. | Work should scale with supplied cells and stop at row 2,001. The parser accepts short rows and constructs every header property for every row before checking row count. Even the small case creates 4,096 pairs. There is no column or expanded-cell budget. Authenticated calls can occupy memory and the event loop. No large expansion was attempted. | `src/server/observations.js` lines 10–58, 95–111 | Check row count during parsing, cap columns and aggregate cells, project only mapped and allowlisted fields. Test bounded rejection with small configurable limits. |
| 2 · Medium | Profile summaries load complete evidence. Run Local's Read case after 20 small and 20 full imports. | A summary needs five scalar fields. Prisma retrieves full rows including traces and records then discards the large fields. Twenty reads used 2,269 Node CPU ms, p95 344 ms rounded, sampled RSS reached 514 MiB. The direct pg query already projects fields. Comparison also reads lists to count imports. | `src/db/repositories.js:578–594`, `src/server/routes/v1.js:167–175,339–375` | Add Prisma select, count imports directly for comparison, fetch only the latest snapshot where applicable. Repeat on identical fixtures. The measurements alone do not establish a leak. |
| 3 · Medium, defense in depth | Parser and readiness work outside the API budget. Run `tests/review/guard-order.test.js` with a one-request allowance. | A second ordinary call returned 429. Malformed JSON still reached parsing (400) and two versioned readiness calls returned 200 and invoked mock storage twice. Body size remains bounded. No infrastructure protection assumed. | `src/server/app.js:118–132`, `src/server/security.js` | Add a cheap early request bound and a separate readiness budget or short-lived coalescing. Keep health checks available. Update this characterization test when the contract changes. |
| 4 · Medium | A valid 256 KiB file cannot be submitted. Local pads a 2,000-row valid CSV to 262,144 bytes. | Normalizer and UI accept this file size. JSON escaping and fields make the body 264,173 bytes, so preview returns 413. A 262,144-byte **body** works. Save has the same parser. | `src/server/app.js:121–131`, `src/server/validation.js:5`, `src/server/observations.js:4`, `src/client/src/pages/ApiObservationsPage.jsx:5,76,199,356` | Define separate bounded file and wire limits. Check serialized size in the UI and state both limits, or accept raw file bytes through a bounded import-specific parser. Preserve caps on other endpoints. |
| 5 · Medium | Policy results imply evidence where none exists. Run browser on its empty profile and inspect the Markdown export. | Expect an explicit default with no inferred model. Markdown says “Unique Leading Model” for generic. The UI silently simulates fixed window 10 per second with 30 requests and labels it inferred. The 20 versus 0 rejections are arithmetically correct for that example. | `src/simulation/client-policy.js:315–323`, `src/client/src/pages/PolicyAdvisorPage.jsx:94–101,310–345`, `src/simulation/policy-simulator.js` | Represent no evidence separately from a unique fit. Display the example model, parameters and workload before running it. Label it illustrative in UI and downloads. |
| 6 · Medium | Inconsistent credential filtering. Local sends a synthetic password marker in notes and calls header extraction with a synthetic Bearer marker in Retry-After. | Expect known credential forms to be excluded from persisted evidence. Registration returns 201 and raw extraction retains the marker even though the numeric hint is ignored. Imports filter both patterns. Static inspection shows snapshot and observation writes use the raw values. No actual secret or cross-user exposure demonstrated. Hosted inspection defaults off. | `src/server/routes/v1.js:149–158`, `src/server/inspection/inspector.js:72–103,126–143,241–262`, `src/server/observations.js:6,135–145` | Share a length, control-character and credential filter across notes and captured evidence including raw metadata. Keep ordinary invalid hints inspectable and warn against entering secrets. |
| 7 · Low | Markdown formatting from profile names. Local creates a name with a newline followed by a synthetic heading. Browser checks a literal HTML-like name. | Expect literal text. A new heading appears in Markdown. React displayed the literal option text. No script execution demonstrated. Impact depends on downstream rendering and sharing. | `src/simulation/client-policy.js:319`, `src/server/routes/v1.js:135–158` | Normalize line breaks and escape Markdown and HTML metacharacters at export. Add a round-trip fixture for both formats. |
| 8 · Low | Offline dependency hygiene. Run `npm explain node-domexception` and inspect the CI workflow. | One deprecated transitive package, node-domexception 1.0.0 via fetch-blob, and checkout/setup-node use movable v4 tags. Neither establishes a vulnerability. | `package-lock.json`, `.github/workflows/ci.yml` | Review upstream updates, pin actions to reviewed commits and verify advisory and signature results in authorized CI. |

## Verification and limits

| Check or command | Result |
|---|---|
| Local Prisma binary with `validate`, `migrate deploy`, `migrate status`, `migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --exit-code` | Passed, seven migrations on fresh database, no schema drift. Existing generated client used. |
| `node --test --test-concurrency=1 tests/*.test.js` | 272/272. Includes separate independent reference models over all five families and workloads, repeated arrivals, exact boundaries, deterministic traces, ties, experiment selection, policy regression and validation. |
| Same command with `tests/integration/*.test.js` and `tests/e2e/*.test.js` separately | 16/16 PostgreSQL integration and 111/111 workflow tests. Workflow harness uses mocked storage where configured. PostgreSQL tests cover ownership, quota races, atomic budgets, rollback, deletion and capacity release. |
| `npm run test:frontend` | 85/85 in eight files. Includes history, comparison, stale responses, auth links, disabled inspection, gateway, empty and failure states. |
| `node --test --test-concurrency=1 tests/review/*.test.js` | 5/5. Guard ordering characterization, explicit mapped CSV and JSON expectations, order, filtering, 500×200 and 20×5,000 core grids and over-limit rejection. Mixed public/private DNS made zero transport calls. Mocked 301/302/303/307/308 each made one pinned request and no follow. |
| `npm run lint`, `npm run build`, `git diff --check` | Passed including lint of additions. Build used a copy to protect existing dist. |
| `npm run benchmark` | Seed 20261021, 11 trials, 1,580 evaluations, 100% top-ranked accuracy, 72.7% ambiguity, 100% parameter recovery when identifiable. Small synthetic grid only. |
| `npm ls --all --offline` and lock inspection | Passed, 375 package entries with registry HTTPS URLs and integrity fields. Integrity field presence does not verify installed bytes. Limited tracked-file pattern check for private-key blocks and common provider key shapes had zero matching files. Local env files ignored and excluded. |
| `pg_dump -Fc` and `pg_restore --exit-on-error --no-owner` to a second empty local test database | Passed after two harness runs. Counts matched for users (2), simulations (96) and inferences (82). No full row comparison or hosted-role exercise. |
| Browser harness, built app, mock repository and email | Chromium 156.0.8078.4 at 360×800 and 1280×800. Eleven signed-in views per size, no page errors, horizontal document overflow, missing main landmark, failed first Tab or visible controls flagged by the basic label heuristic. JSON and Markdown downloads matched API data. Fallback result verified independently. |

The local HTTP harness used real Prisma writes and mocked email for signup, verification and sign-in, session cookies with CSRF headers, profile creation, policy, imports, simulation, inference, readback and deletion followed by 404. At 100 ms intervals and 3 per 1,000 ms the accepted zero-based positions were 0–2, 10–12 and 20–22. The separate synthetic trace with these labels scored zero mismatches for both fixed window and sliding log. For the grid checks only limit 3 should win. Existing tests cover malformed CSV, quoting, invalid dates, status ambiguity, invalid JSON, mismatched saved evidence, policy pacing, signup/reset races and cross-account access. No inference about provider identity follows from a tie.

### Defensive review

- Checked browser/API, account/storage and outbound trust boundaries. Argon2 password hashing, hashed session lookups, rotation and reset revocation, seven-day absolute and one-day idle expiry, hosted Secure HttpOnly host-prefixed session cookies and readable CSRF cookies are present. Origin allowlisting and matching cookie/header checks protect cookie writes with pre-auth exceptions. Bearer requests are treated separately. Tests exercised denied origins, malformed credentials, CSRF, isolation and shared throttling failures. No credential guessing.
- Reviewed Helmet, no-store, route-based logs, generic server errors, React output and parameterized repository paths. The readiness raw query uses static migration checks with parameters. No general-purpose HTML sink observed in reviewed UI. Log and secret checks were limited to reviewed paths and tracked files.
- Inspection requires a verified operator and explicit acknowledgement, with separate hosted and outbound feature gates. HTTPS ports 443/8443, all-address checks, address pinning, TLS verification, timeout, cancellation and response-size checks are covered by code and synthetic tests. Tests cover stop conditions, durable leases and shared budgets. Configured caps are 25 per run, 30/hour and 100/day per profile, user and host, 60/hour and 200/day globally, one active job and two queued. No destination was probed.
- API limits are 2,000 simulation requests, 2,000 inference observations, 100 candidates and 25,000 evaluations. Core limits are higher as tested separately. The ordinary guard has two expensive slots. Default repeated requests verified the ninth expensive and 121st general requests returned 429 with positive Retry-After. General counting includes the expensive calls. Health/readiness and parser errors run before the general guard, so application counters do not bound those costs. Review edge request and body protections separately before relying on them.

## Bounded local stress

Darwin arm64, 10 logical CPUs, 16 GiB, Node 26.11.1, PostgreSQL 15.19, loopback Express and Prisma with five database connections. HTTP client and server shared a Node process and one verified synthetic account. Each row used four successive batches of 1, 4, 5 and 10 parallel clients, 20 requests total, except Default which used one sequential client for 121 calls. No think time. A 55-second watchdog and a sampled 1 GiB RSS stop applied per measured scenario. Each completed within two seconds. No instability or unexpected response in the measured cases. CSV file-size mismatch was a separate diagnostic.

The isolated throughput harness sets general and expensive limits to 1,000 and 500 per minute and ten computation slots. Default uses a fresh guard with 120 and eight per minute and two slots. No production changes. Rates count completed responses including deliberate rejections. Latencies measure fetch through parsing the response in milliseconds, nearest rank, so p99 for 20 samples is the maximum. CPU is cumulative process user plus system milliseconds per row. RSS is maximum sampled at request completion, includes memory retained from earlier rows and excludes the database. Throughput includes checks. No separate PostgreSQL CPU or memory profile was collected.

| Scenario | HTTP | req/s | p50 ms | p95 ms | p99 ms | CPU ms | RSS MiB |
|---|---:|---:|---:|---:|---:|---:|---:|
| CSV save | 201 | 401 | 9.9 | 18.4 | 19.7 | 64 | 123 |
| CSV wire | 200 | 147 | 35.4 | 60.0 | 60.6 | 213 | 216 |
| JSON save | 201 | 26 | 129.7 | 438.3 | 472.2 | 643 | 216 |
| Sim 24 | 201 | 599 | 6.7 | 12.0 | 12.9 | 40 | 215 |
| Sim 2000 | 201 | 107 | 30.7 | 81.3 | 89.4 | 185 | 226 |
| Grid 24x5 | 201 | 780 | 5.2 | 8.8 | 9.5 | 30 | 227 |
| Grid 250x100 | 201 | 66 | 60.9 | 137.4 | 149.7 | 320 | 253 |
| Read | 200 | 19 | 320.1 | 343.9 | 344.0 | 2269 | 514 |
| Rows+ | 422 | 1090 | 3.5 | 8.3 | 8.3 | 35 | 515 |
| Bytes+ | 413 | 1836 | 2.1 | 4.1 | 4.2 | 13 | 521 |
| Sim+ | 422 | 2669 | 1.7 | 2.1 | 2.1 | 16 | 522 |
| Grid+ | 422 | 3757 | 1.0 | 2.1 | 2.2 | 9 | 522 |
| Eval+ | 422 | 2206 | 2.6 | 3.2 | 3.2 | 19 | 522 |
| Default | mixed | 1601 | 0.5 | 1.3 | 1.7 | 77 | 525 |

- CSV save uses 24 rows. CSV wire previews 2,000 rows padded to exactly 262,144 serialized bytes. JSON save persists 2,000 rows. Sim counts are virtual requests. Grid sizes are observations × candidates. Read checks 40 import summaries.
- Error rate by row was 0% unexpected. Successful rows had 0% HTTP errors. Each plus row had 100% intentional 4xx for 2,001 rows, 262,145 wire bytes, 2,001 simulation requests, 101 candidates or 25,100 evaluations respectively. Default had eight 201s, 111 200s and two 429s (1.65%). Total measured 381 requests, zero unexpected errors and zero 5xx.
- The earlier run measured 37 JSON saves/s versus 26 here and 27 reads/s versus 19 here. Neither run predicts sustained throughput, serverless concurrency or production capacity.

## Reproduction and gaps

Use a clean temporary copy including the new tests, existing dependencies, generated Prisma client, build inputs and documentation. Exclude credentials, environment files and existing builds. Use a clean environment. The review used a Node socket guard for non-loopback TCP, injected inspection transports and a browser route restricted to its loopback origin. Only use a fresh disposable local cluster. The test cluster was initialized with role review and C locale, bound to 127.0.0.1 on port 58347, then stopped. The harness retains synthetic account and analysis rows until disposal.

```sh
export LC_ALL=C CHECKPOINT_DISABLE=1 npm_config_offline=true
export DATABASE_URL=postgresql://review@127.0.0.1:58347/limitscope_test
export DIRECT_URL="$DATABASE_URL" LIMITSCOPE_TEST_DATABASE_URL="$DATABASE_URL"
node_modules/.bin/prisma validate
node_modules/.bin/prisma migrate deploy
node_modules/.bin/prisma migrate status
node_modules/.bin/prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --exit-code
for suite in . integration e2e review; do
  node --test --test-concurrency=1 tests/"$suite"/*.test.js || exit 1
done
npm run test:frontend
npm run lint
npm run build
npm run benchmark
npm ls --all --offline
DISPOSABLE_REVIEW=yes node tests/review/local.js
# PW_ENTRY must point to an already installed Playwright index.mjs with matching Chromium.
node tests/review/browser.js
```

Initial setup failures were local to the review. PostgreSQL needed LC_ALL=C. Node rejected test concurrency in NODE_OPTIONS, so it was passed directly. Python Playwright was absent and the existing Node Playwright and Chromium cache worked. The first browser simulation timed out because the temporary server captured the origin list before assignment. Binding the test listener first let the normal origin guard validate the browser. An initial guard test doubled the API prefix and received 429. Using the correct absolute local URL gave the recorded result. No production code changed.

No installations, registry queries, live OAuth, SMTP delivery, real provider inspection, remote scans, hosted settings, scheduled jobs, staging or production checks. Online npm advisory and signature verification would require third-party access and remain unverified. The local database used its disposable owner and PostgreSQL 15 instead of CI's 16. Repository integration exercises 18 reservation operations through a five-connection pool. HTTP loads peaked at ten clients. No destructive exhaustion, long soak, full accessibility audit, screen reader, contrast assessment, other browser engines or physical devices. Browser testing used a mock repository and a pre-established session. Real database workflows were exercised separately over HTTP. The browser check reports layout and label warnings for review, without asserting WCAG compliance.
