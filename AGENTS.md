# Instructions for coding assistants

- Read the [project context](AI_CONTEXT.md), [progress log](docs/PROGRESS.md) and relevant requirements before editing. Check Git status and preserve unrelated work.
- Keep simulation deterministic. Keep independent reference implementations separate from the production limiters.
- Preserve loopback restrictions, explicit authorization and ownership checks. Use synthetic fixtures for network tests.
- Keep credentials outside Git. Use a disposable test database for database-backed checks.
- Follow the [verification guide](docs/BEST_PRACTICES.md). Report failures, skips and checks that could not run. Record significant design changes in the decision log.
