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

These are enforced in the simulation and API code where possible, not a claim that misuse is completely prevented. The simulation modules contain no network imports and accept only numeric configuration and timestamps; they do not accept targets, URLs, or executable input. Trace generation bounds each trace to 10,000 requests and one simulated day, and bounds configured observation noise at 25%.

## API and process enforcement

The Express API accepts only five known limiter models, strict JSON request
shapes, and finite caller-supplied search spaces. It sets a 256 KiB JSON body
limit, caps generated traces at 2,000 requests per API call, inference at 100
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
counters remain per-instance; hosted deployments need platform edge controls for
global limits. No deployment-level outbound firewall is configured; CI and
package tooling require network access. The project does not claim complete
misuse prevention.

API profile URLs are accepted as descriptive metadata or authorized targets. For active inspection, LimitScope enforces strict SSRF protections and Anti-DDoS safety controls:
- **SSRF Prevention**: All outbound inspection requests are strictly HTTPS only. Hostnames are resolved to IP addresses prior to connecting; connections to loopback (`127.0.0.0/8`, `::1`), private ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`), link-local (`169.254.0.0/16`, `fe80::/10`), and cloud metadata services (`169.254.169.254`, `metadata.google.internal`) are unconditionally rejected.
- **DNS Rebinding Mitigation**: Outbound TCP/TLS connections are pinned to the verified safe IP address using custom Node.js `https.request` host/servername mapping, eliminating time-of-check to time-of-use (TOCTOU) DNS rebinding attacks.
- **Anti-DDoS Outbound Budgets**: Outbound requests are governed by persistent atomic request counters: Max 5 req/hour per profile, Max 10 req/hour per host, and Max 30 req/hour globally. Active observation runs are limited to a maximum concurrency of 1 globally.
- **Operator Authorization**: Active inspection and controlled observation require explicit operator authorization acknowledgement (`authAck: true`) on every call.
- **Zero Aggressive Probing**: One-shot inspection sends exactly 1 read-only request. Observation runs are bounded to 2-25 requests with a mandatory 2000ms minimum inter-arrival delay. Runs halt immediately upon receiving HTTP 429, 401/403 errors, quota exhaustion, or unexpected redirects.

See [security-and-operations.md](security-and-operations.md) for exact access policy, quotas, startup, database roles, backups, and known operational limits.
