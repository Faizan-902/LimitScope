# Roadmap

## Foundation

- [x] Implement five virtual limiters and independent reference models.
- [x] Persist owner-scoped results and test concurrent quotas.
- [x] Verify migrations, backup recovery and frontend workflows in CI.

## First release

Demonstrate [F01–F03](REQUIREMENTS.md) by sending six virtual requests at 900 ms with a limit of five per 1,000 ms. At 1,000 ms, a fixed window anchored at zero resets. A sliding log still counts the five accepted requests. Compare those predictions to explain why timing matters.

For F04–F05, import authorized observations, fit a grid, associate the matching evidence and compare paced and unpaced rejection counts.

- [ ] Verify account confirmation and password recovery through the hosted mail provider.
- [ ] Confirm a fresh Google sign-in returns to the dashboard and survives a reload.
- [ ] Confirm a scheduled retention run in production.

## Later versions

Expand benchmark fixtures if more traces expose ambiguous cases. Reassess hosted inspection only after environment-specific authorization, network and concurrency controls have been verified.
