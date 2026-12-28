# Decision log

Recorded on 2026-12-23 by the project maintainer’s documentation assistant. These entries describe implemented choices. The original decision dates are unknown.

## D01 Simulation first

**Adopted for F01–F03.** Virtual time makes burst experiments repeatable without sending provider requests. Direct measurement can reveal conditions absent from a model, but requires permission and strict request budgets. Revisit hosted measurement after the [safety checks](safety.md) are verified.

## D02 Bounded in-process replay

**Adopted for F02.** The API and CLI can call the same [inference library](../src/simulation/inference.js). A finite grid limits CPU use and exposes tied fits. It can miss parameters outside the grid. Compare worker-based execution if measured API latency becomes unacceptable.

## D03 Transactional ownership and quotas

**Adopted for F05.** PostgreSQL enforces relationships across instances. Transaction locks serialize quota checks and inserts, which can delay concurrent writers. Consider finer-grained locks if measured contention warrants the extra complexity. See [database tests](../tests/integration/postgres.test.js).

## D04 Bound import parsing and probe work

**Adopted for F05.** Limit CSV expansion to 64,000 cells and 128 columns while retaining all 2,000 rows for common files of up to 32 columns. Project only mapped and allowlisted fields. Authenticated import requests allow six encoded bytes per file byte plus 8 KiB for mapping and framing. Keep other JSON limits unchanged. Readiness checks use a separate per-process IP budget so each admitted probe observes current database state without depending on a database-backed counter. The budget resets with the process.

## D05 Keep illustrative policies distinct from inferred results

**Adopted for F04.** Preserve the generic policy identifier for compatibility and include explicit example parameters when there is no inferred candidate. Rebuild displayed Markdown from structured policy data on read to correct old labels and escape names without modifying stored evidence.

## D06 Use native DOMException on supported Node versions

The local CommonJS adapter satisfies fetch-blob 3's node-domexception import with the runtime constructor. Remove the file dependency when the transitive dependency no longer needs the polyfill. CI checks the lockfile link and pins external actions by commit.

## D07 Optional Groq explanations

Setting the server secret `GROQ_API_KEY` enables an explicit explanation request after inference. The authenticated endpoint checks ownership and shares the expensive request budget. Only aggregate counts and best model names go to Groq. Explanations are temporary display text and never influence rankings, experiments or policy generation. Removing the key and redeploying disables the feature.

## D08 Passive application integration

Use the existing authenticated import, ownership and inference paths for external observations. A dependency-free JavaScript module records explicitly supplied response metadata in memory. Developers review and transfer sanitized JSON themselves. This avoids an ingestion credential, global HTTP interception and new outbound permissions. Browser header visibility depends on the upstream service's CORS policy.
