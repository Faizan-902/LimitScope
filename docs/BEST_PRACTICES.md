# Engineering practices

- Keep model rules under `src/simulation/limiters` and check them against independent reference models. Use names such as `windowMs` to make units explicit.
- Validate inputs, session ownership and quotas on the server. Keep tokens and connection strings out of logs and fixtures.
- Distinguish loading, empty and failed requests. Cancel stale reads when switching profiles. Check saved records before retrying a write.
- Cover valid inputs, boundary values, denied access and concurrent updates. Review the staged diff before publishing.

## Verification

Follow the [setup guide](../README.md#quick-start). For database tests, point `DATABASE_URL`, `DIRECT_URL` and `LIMITSCOPE_TEST_DATABASE_URL` at the same disposable PostgreSQL database with a test marker in its name.

```sh
npm ci
npx prisma generate
npx prisma validate
npx prisma migrate deploy
npm test
npm run test:integration
node --test tests/review/*.test.js
npm run test:e2e
npm run test:frontend
npm run lint
npm run build
npm run benchmark
npm audit --audit-level=high
git diff --check
```

Check both database-backed suites for zero skips. The [CI workflow](../.github/workflows/ci.yml) also checks schema drift, backup recovery and package signatures.
