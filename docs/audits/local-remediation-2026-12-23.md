# LimitScope local remediation · 23 December 2026

The [original review](local-review-2026-12-23.md) is the baseline. All eight changes were made locally. No deployment, push, package download, live API test or production data change took place. See [decisions D04–D06](../DECISIONS.md#d04-bound-import-parsing-and-probe-work).

## Findings in priority order

| Priority | Before | After | Regression coverage |
|---|---|---|---|
| 1 · High potential | CSV allocated every header on each short row before checking row count. | The parser stops at 128 columns, 2,000 data rows or 64,000 expanded cells and only builds mapped and allowlisted properties. A 2,000-row CSV now allows 32 columns. Blank lines remain excluded. | `tests/route-regressions.test.js` checks 128×500, 129 columns, 128×501 and 2,001 rows with a malformed tail. No destructive exhaustion test. |
| 2 · Medium | Profile history fetched traces and records then discarded them. Comparison fetched lists to count them. | Prisma selects five fields. Both adapters count by profile. Comparison and policy use one latest snapshot after ownership checks. | `tests/prisma.test.js`, `tests/integration/postgres.test.js`, `tests/route-regressions.test.js` and the Read workload. |
| 3 · Medium | Malformed JSON still parsed after exhaustion. Readiness called storage without a budget. | General checks precede parsing. Readiness aliases share 30 probes per minute per IP per process. Admitted probes query current state. Liveness remains separate. | `tests/review/guard-order.test.js` checks rejection, aliases, read count and reset. Existing outage tests verify immediate recovery. |
| 4 · Medium | A 262,144-byte CSV became 264,173 bytes in transit and got 413. | The same file succeeds. Authenticated, CSRF-checked import preview and save permit 1,544 KiB including escaping and framing. Both enforce a 256 KiB decoded file limit. Other JSON stays at 256 KiB. | `tests/e2e/tier2-boundary-corner.test.js` checks CSV and JSON preview and save, one byte over, and the ordinary API cap. The local harness checks the original fixture and the new envelope limit. |
| 5 · Medium | Generic policies claimed a unique match and silently used a fallback simulation. | UI and downloads identify an illustrative fixed window of 10 per 1,000 ms over 30 requests. Generic results list no tied candidates. Legacy policy downloads are regenerated in memory. | `tests/client-policy.test.js` and `tests/review/browser.js` check the example, saved exports and 20 versus zero rejections. |
| 6 · Medium | Synthetic password notes were accepted and credential-shaped raw hints were retained. | The shared filter rejects those notes with 422 and removes unsafe captured values, including from snapshot metadata. Ordinary invalid hints remain visible. Filtering is heuristic. Existing database records were untouched. | `tests/inspection-security.test.js`, `tests/route-regressions.test.js` and the HTTP harness. |
| 7 · Low | Profile text could introduce headings and HTML into Markdown. | Markdown collapses controls and encodes punctuation. JSON preserves the name. | Current and legacy round trips in `tests/client-policy.test.js`, special characters in tier 2 and Chromium downloads. |
| 8 · Low | Registry polyfill deprecated, CI actions used movable tags. | The lockfile maps the dependency to a project adapter exporting Node's native DOMException. Checkout and setup-node use full commit IDs. CI runs the review regression tests. | `tests/ci.test.js`, offline npm tree, lockfile dry run and fetch-blob module load. Remote action contents, signatures and advisories were outside the permitted scope. |

## Reproduction and scope

Use the [isolated setup and commands](local-review-2026-12-23.md#reproduction-and-gaps) with the additional `packages/` directory. Existing dependencies and generated Prisma client were copied into scratch space. Only there, replace the copied node-domexception directory with a link to `../packages/native-domexception` from node_modules. The working tree's installed packages were left untouched. Lockfile generation used offline package-lock-only mode in scratch. The dry run used a second directory containing manifests and the adapter only.

- Backend, integration, workflows and review ran using `node --test --test-concurrency=1` separately for each test glob. Vitest used `npm run test:frontend`. The initial readiness cache caused four workflow failures by masking a database transition and leaving the mock offline. The cache was removed. A dedicated limiter now preserves immediate outage detection. The existing reserved .invalid lookup test now mocks the resolver directly. No real provider endpoints were used.
- Additional checks included local Prisma validation, seven migrations, migration status, zero schema drift, `npm ls --all --offline`, `npm ci --offline --dry-run --ignore-scripts --no-audit --no-fund`, lint, build, benchmark and `git diff --check`. No clean installation or GitHub Actions execution was performed.
- The browser harness uses Chromium with in-memory accounts and mocked mail. The stress harness uses authenticated HTTP and disposable PostgreSQL. Live mail, Google, staging, production, external inspection, long soaks, full accessibility and cross-browser testing remain outside this evidence.

## Final results

| Suite | Before | After | Failed or skipped in final run |
|---|---:|---:|---:|
| Backend | 272 | 279 | 0 |
| PostgreSQL integration | 16 | 16 | 0 |
| Workflow | 111 | 112 | 0 |
| Review | 5 | 5 | 0 |
| Frontend | 85 | 85 | 0 |
| **Total** | **489** | **497** | **0** |

All additional local checks above passed. A local pg_dump and pg_restore to a second disposable database matched the counts after both stress runs (2 users, 96 simulations and 82 inferences). Chromium 156.0.8078.4 passed the example label, result and export checks at 360×800 and 1280×800 with no layout warnings. The seeded benchmark again reported 11 trials, 100% top-ranked accuracy, 72.7% ambiguity and 100% parameter recovery when identifiable.

## Local stress results

Each cell shows baseline → final. Node 26.11.1 and PostgreSQL 15.19 ran on Darwin arm64 with 10 logical CPUs and 16 GiB memory. Each scenario used batches of 1, 4, 5 and 10 clients (20 requests) except Default, which used 121 sequential requests. The watchdog remained 55 seconds per scenario with a sampled 1 GiB RSS stop. Every row completed in under two seconds. The isolated throughput harness allowed ten computation slots, 1,000 general and 500 expensive requests/minute. Default measured the normal 120/8 limits separately. Node CPU includes client and server, excludes PostgreSQL and is cumulative per scenario. RSS is the peak sampled at request completion and includes retained allocations. Percentiles use nearest rank. For 20 samples p99 is the maximum.

| Workload | HTTP | req/s | p50 ms | p95 ms | p99 ms | CPU ms | RSS MiB |
|---|---|---:|---:|---:|---:|---:|---:|
| CSV save | 201 | 401 → 482 | 9.9 → 7.9 | 18.4 → 15.0 | 19.7 → 16.2 | 64 → 52 | 123 → 135 |
| CSV wire | 200 | 147 → 158 | 35.4 → 33.4 | 60.0 → 56.2 | 60.6 → 56.7 | 213 → 208 | 216 → 222 |
| JSON save | 201 | 26 → 36 | 129.7 → 100.6 | 438.3 → 254.4 | 472.2 → 279.4 | 643 → 540 | 216 → 261 |
| Sim 24 | 201 | 599 → 867 | 6.7 → 4.3 | 12.0 → 7.9 | 12.9 → 8.5 | 40 → 28 | 215 → 242 |
| Sim 2000 | 201 | 107 → 116 | 30.7 → 29.5 | 81.3 → 76.8 | 89.4 → 84.6 | 185 → 169 | 226 → 246 |
| Grid 24x5 | 201 | 780 → 807 | 5.2 → 5.2 | 8.8 → 8.9 | 9.5 → 9.7 | 30 → 27 | 227 → 246 |
| Grid 250x100 | 201 | 66 → 70 | 60.9 → 55.8 | 137.4 → 126.4 | 149.7 → 138.0 | 320 → 278 | 253 → 267 |
| Read | 200 | 19 → 2155 | 320.1 → 2.2 | 343.9 → 3.1 | 344.0 → 3.1 | 2269 → 24 | 514 → 267 |
| Rows+ | 422 | 1090 → 1668 | 3.5 → 3.4 | 8.3 → 4.1 | 8.3 → 4.1 | 35 → 39 | 515 → 269 |
| Bytes+ | 413 | 1836 → 942 | 2.1 → 4.7 | 4.1 → 10.4 | 4.2 → 10.5 | 13 → 51 | 521 → 331 |
| Sim+ | 422 | 2669 → 3991 | 1.7 → 1.1 | 2.1 → 1.6 | 2.1 → 1.6 | 16 → 10 | 522 → 331 |
| Grid+ | 422 | 3757 → 4510 | 1.0 → 1.0 | 2.1 → 1.6 | 2.2 → 1.7 | 9 → 8 | 522 → 332 |
| Eval+ | 422 | 2206 → 3131 | 2.6 → 1.5 | 3.2 → 2.4 | 3.2 → 2.4 | 19 → 11 | 522 → 332 |
| Default | mixed | 1601 → 1758 | 0.5 → 0.5 | 1.3 → 1.2 | 1.7 → 2.7 | 77 → 68 | 525 → 332 |

CSV save used 24 rows. CSV wire preview used 2,000 rows in the same 256 KiB serialized request in both runs. JSON save used 2,000 rows. Grid dimensions are observations × candidates. Read fetched the same 40 import summaries in each run. Rows+, Sim+, Grid+ and Eval+ sent 2,001 rows, 2,001 requests, 101 candidates and 25,100 evaluations respectively. **Bytes+ changed size** to stay one byte above the wire cap, from 262,145 to 1,581,057 bytes. Its higher latency reflects a different workload. The separately checked 256 KiB file now passes.

Each measured run completed 381 requests with zero unexpected errors and zero 5xx. Each success row had 0% HTTP errors. Each plus row had 100% expected rejections. Default had 8 creates, 111 successful reads and two expected 429s (1.65%) with Retry-After. The first post-fix run also showed 3.3 ms p95 and 23 ms total Node CPU for Read, consistent with the repeat. The default p99 increased and smaller timings varied. These are short local samples, insufficient for production capacity claims.
