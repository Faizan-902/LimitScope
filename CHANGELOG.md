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

- Six migrations applied to a fresh disposable database on the local PostgreSQL 18.6 server; GitHub CI separately verifies PostgreSQL 16.
- Backend suite: 344 tests passed, zero failures or skips. This includes the synthetic E2E tests.
- Separate PostgreSQL integration suite: 9 passed. Separate synthetic E2E invocation: 111 passed.
- Frontend suite: 60 passed. ESLint, production build, and whitespace checks passed.
- Dependency audit: zero reported vulnerabilities. Eleven deterministic benchmark fixtures completed.
- Local responsive and navigation checks were performed in the preceding UI iteration; these do not establish full WCAG conformance or verify production providers.

Production deployment and external authentication delivery require separate live verification.
