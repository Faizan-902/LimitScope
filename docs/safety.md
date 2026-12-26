# Initial safety boundaries

LimitScope is intended to reason about **predefined simulations**. The application must not become a live rate-limit probing service.

## Product constraints

- Accept only predefined simulation models and bounded simulation parameters.
- Do not accept arbitrary external URLs or targets. The only outbound path is the
  explicit, authorized inspection/observation workflow with its SSRF and budget
  guardrails.
- Do not send unsolicited probe traffic. One-shot inspection sends one request;
  observation runs are explicitly bounded and acknowledge operator authorization.
- Do not execute uploaded code or user-supplied scripts.
- Keep the simulation engine independent of network access.
- Add explicit input-size, step-count, and execution-time limits when simulation features are implemented.
- Apply outbound network restrictions in deployment and CI environments where supported.

These are enforced in the simulation and API code where possible, not a claim that misuse is completely prevented. The simulation modules contain no network imports and accept only numeric configuration and timestamps; they do not accept targets, URLs, or executable input. The simulation engine bounds generated traces to 10,000 requests and one simulated day, and bounds configured observation noise at 25%; the API has a stricter 2,000-request limit per call.

## API and process enforcement

The Express API accepts only five known limiter models, strict JSON request
shapes, and finite caller-supplied search spaces. The general budget runs before parsing. Readiness aliases share a separate
per-process limit of 30 requests per minute per client IP. Liveness stays independent.
The default JSON body limit is 256 KiB. Authenticated import preview and save
allow a [larger encoded envelope](api-observations.md#limits-and-routes) after
the computation guard while retaining the 256 KiB file cap. The API caps generated traces at 2,000 requests per API call, inference at 100
candidates/2,000 observations/25,000 candidate-request evaluations, and
experiment selection at 20 candidates/20 schedules/10 requests per schedule/20,000
evaluations. The benchmark endpoint accepts only an empty JSON body and calls the
existing fixed benchmark runner. Express disables `X-Powered-By`, Helmet supplies
common security headers, responses are marked `no-store`, and local mode binds to
`127.0.0.1`. PostgreSQL pool sizes, connection/query timeouts, statement timeout,
server request timeouts, and Prisma migration operations are bounded.

Database values are passed as PostgreSQL parameters. Error responses omit stack
traces and connection details. PostgreSQL, the configured SMTP transport, and
Google OAuth endpoints (when enabled) are the application's network dependencies.
Authentication exists in both access modes; it is not authorization to inspect
arbitrary third-party systems. Hosted mode requires exact HTTPS origins and
complete SMTP configuration at startup. Per-peer API and expensive-operation
limits, a process-wide concurrent-work cap, JSON request limits, algorithm
bounds, and persisted-record caps are enforced in code. General rate-limit
counters are shared through PostgreSQL in hosted mode and remain per-instance
locally. The simultaneous expensive-operation cap is per-instance, so hosted
deployments still need fleet-wide concurrency control. No deployment-level outbound firewall is configured; CI and
package tooling require network access. The project does not claim complete
misuse prevention.

API profile URLs are accepted as descriptive metadata or authorized targets. For active inspection, LimitScope enforces strict SSRF protections and Anti-DDoS safety controls:
- **SSRF Prevention**: All outbound inspection requests are strictly HTTPS only. Hostnames are resolved to IP addresses prior to connecting; connections to loopback (`127.0.0.0/8`, `::1`), private ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`), link-local (`169.254.0.0/16`, `fe80::/10`), and cloud metadata services (`169.254.169.254`, `metadata.google.internal`) are unconditionally rejected.
- **DNS Rebinding Mitigation**: Every resolver result must pass the address policy before transport starts. The HTTPS client connects directly to a validated address through a dedicated agent with proxy settings, keep-alive and TLS session caching disabled. It preserves certificate verification and sends SNI for DNS names. A read-only request may try another validated address only when the first connection could not be opened. TLS and response errors end the attempt.
- **Inspection Timeout**: The per-request timeout covers DNS resolution and HTTPS transport together. If DNS resolution exceeds the deadline, no connection starts, even if the resolver later returns.
- **Observation Cancellation**: A disconnected client stops a queued or running observation, cancels any pacing wait or HTTPS request, and releases held slots. A late DNS result cannot start another connection. The run skips import creation when it detects cancellation before the write. Hosted runs reserve 60 seconds for setup and persistence within a 300-second execution budget. The standalone HTTP server keeps the finite observation socket timeout separate from its shorter inbound request timeout.
- **Outbound Budgets**: Atomic reservations limit each profile and host to 30 requests/hour and 100/day, and the application overall to 60/hour and 200/day. Each job acquires a concurrency slot before reserving quota; a denied slot consumes no outbound budget. One-shot inspection reserves 1 request; a controlled run reserves its full count before sending traffic. Durable leases allow at most one outbound job and one observation run across instances.
- **Lease-Loss Stop**: A controlled run checks its lease before each request. If renewal fails after observations were collected, it sends no further request and saves only the partial trace with a stop reason. A failure before the first request returns an error without storing an empty trace. Trace timestamps measure request starts after the lease check, relative to the first request.
- **Operator Authorization**: Active inspection and controlled observation require explicit operator authorization acknowledgement (`authAck: true`) on every call.
- **Zero Aggressive Probing**: One-shot inspection sends exactly 1 read-only request. Observation runs are bounded to 2-25 requests with a mandatory 2000ms minimum inter-arrival delay. Runs halt immediately upon receiving HTTP 429, 401/403 errors, quota exhaustion, or unexpected redirects.

See [security-and-operations.md](security-and-operations.md) for exact access policy, quotas, startup, database roles, backups, and known operational limits.
