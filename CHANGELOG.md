# Changelog

## Unreleased

### Changed

- Reworked the dashboard into a responsive dark observatory, with consistent forms, tables, authentication screens, keyboard focus, and reduced-motion support.
- Added an original metallic limiter illustration with a user-controlled motion toggle.

### Fixed

- Corrected navigation after reload and browser history changes.
- Prevented stale profile responses and earlier traces from replacing the current selection.
- Corrected policy evidence matching across JSON field order changes.
- Report clipboard failures accurately and tolerate malformed CSRF cookie encoding.
- Corrected bucket pacing, numeric boundaries, generated-client cooldowns, and queue handling.
- Made password reset, session rotation, account ownership, and per-user quotas transactional.
- Bounded outbound DNS and transport timeouts and fenced distributed inspection leases.
- Return retryable, non-cacheable JSON errors if serverless initialization fails.
- Use PostgreSQL 16 backup and restore clients from the CI service container, avoiding incompatible SQL emitted by newer runner-installed clients.

### Security

- Added Content Security Policy and Permissions Policy headers for hosted static pages.
- Require explicit authorization for active inspection and preserve disabled hosted inspection defaults.
- Added bounded retention tooling and migration checks for account ownership, session activity, and lease tokens.

### Validation

- Seven migrations applied on fresh PostgreSQL 16. Prisma reported no schema drift.
- Backend: 271 passed. PostgreSQL integration: 16 passed. Synthetic E2E: 111 passed. Frontend: 84 passed. Zero skips.
- Lint, production build, and whitespace checks passed on Node 22.13.0 and Node 24.22.3.
- Dependency audit: zero reported vulnerabilities. Eleven deterministic benchmark fixtures completed.
- Local responsive and navigation checks were performed in the preceding UI iteration; these do not establish full WCAG conformance or verify production providers.

The protected Preview still needs its runtime database configuration and SMTP authentication corrected before production promotion.
