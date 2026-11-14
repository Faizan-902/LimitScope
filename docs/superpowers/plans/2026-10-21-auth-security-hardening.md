# LimitScope — Authentication Security Hardening (2026-10-21)

## Constraints

- Do not reset databases, print secrets, commit, push, or deploy.
- Preserve email/password auth, Google Sign-In only on the Sign In page, and
  existing local sessions.
- Never weaken a check to make a test pass.
- Production claims require deployment evidence; none is available in this
  workspace.

## Findings and decisions

| # | Finding | Severity | Decision |
|---|---------|----------|----------|
| 1 | `verifyCsrf` is exported but never mounted. Session-cookie POSTs rely only on the Origin guard. | High | Mount a global, session-cookie-only double-submit check after `authenticate`; constant-time compare; explicit pre-auth exemptions; keep OAuth callback (GET) untouched. |
| 2 | Auth rate limiting is process-local (`Map`), so Vercel instances each allow the full budget. | High | Reuse the durable `RequestBudget` table through `checkAndReserveBudgetBatch` in hosted mode; memory store locally. Fail closed (503) if the shared store errors. Add retention pruning. |
| 3 | Session/CSRF cookies lack `__Host-`. Local HTTP cannot use the prefix. | Medium | Use `__Host-` names in hosted (HTTPS) mode and accept only those there; legacy names are local-only. Hosted users sign in once after upgrade. Clear all four names on logout. |
| 4 | `trust proxy` / XFF handling must match Vercel. | Verify only | Vercel overwrites `X-Forwarded-For` with the client IP; one trusted hop is correct. Add a regression test proving a spoofed XFF is ignored when proxy trust is off. |
| 5 | OAuth lacks PKCE and audit events. | Medium | Add S256 PKCE with an HttpOnly verifier cookie; record minimal success/failure audit events without tokens, codes, emails, or subjects. |
| 6 | `authError` stays in the URL after display. | Low | Read once, then `history.replaceState` removing only `authError`. |
| 7 | Idle expiry is measured from `createdAt` (not last use). | Low | Out of scope this round: fixing it needs a `lastUsedAt` column plus per-request writes. Documented, not changed. |
| 8 | Independent review found the hosted legacy-cookie fallback is a session-fixation primitive; shared limiter key collision between verify-email and resend; missing reset-password limit; malformed auth input returned 500; Vercel could run in local-only mode. | High/Medium | Removed hosted legacy fallback; distinct `verify_email` / `resend_verification` keys; added `reset_password` limit; route-boundary 400 helpers; fail-fast guard for deployed Vercel. |

## Files and interfaces

### 1. CSRF

- `src/server/auth/middleware.js`
  - `createAuthMiddleware(repository, { rateLimitStore, csrfExemptPaths } = {})`
  - `verifyCsrf(request, _response, next)`:
    - only `POST/PUT/PATCH/DELETE`;
    - skip when no session cookie is present (Bearer/API clients are not CSRF-able);
    - skip `csrfExemptPaths` (default: signin, signup, forgot-password,
      reset-password, verify-email, resend-verification);
    - read the CSRF cookie by the single name valid for the access mode;
    - require header, cookie, and `safeCompare`.
- `src/server/app.js`: mount `authMiddleware.verifyCsrf` on `/api/v1` after
  `authenticate`.
- `src/server/auth/session.js`: `readCsrfToken(request)` helper.

### 2. Shared auth rate limiting

- New `src/server/auth/rate-limit-store.js`:
  - `createMemoryRateLimitStore({ now })` → `{ consume(key, { limit, windowMs }) }`.
  - `createSharedRateLimitStore({ repository, now, pruneIntervalMs, retentionMs })`
    → same interface, using `repository.checkAndReserveBudgetBatch` with
    `scopeType = 'auth_rate_limit'`, `windowType = 'fixed_window'`, and an
    epoch-aligned `windowStart`.
  - Shared store throws when the repository cannot reserve (caller fails closed).
- `src/db/repositories.js`:
  - add `pruneRequestBudgets({ scopeType, before })` (`deleteMany`, no schema change).
- `src/server/auth/middleware.js`: `rateLimit` becomes async, awaits
  `store.consume`, returns 429 when denied and 503
  (`AUTH_RATE_LIMIT_UNAVAILABLE`) when the store throws.
- `src/server/app.js`: `accessMode` option; hosted → shared store, local → memory.
- `src/server/index.js`, `api/index.js`: pass `accessMode`; `assertDeployedAccessMode`
  rejects local-only on deployed Vercel (`production`/`preview`).

### 3. `__Host-` cookies

- `src/server/auth/session.js`:
  - legacy names `limitscope_session`, `limitscope_csrf`;
  - prefixed names `__Host-limitscope_session`, `__Host-limitscope_csrf`;
  - `useHostPrefixedCookies()` true only in hosted mode (HTTPS, Secure cookies);
  - `getSessionCookieName`, `getSessionCookieNames`, `getCsrfCookieName`,
    `getCsrfCookieNames`, `readCsrfToken`;
  - reads use exactly one name: `__Host-` in hosted mode, legacy locally;
  - `extractSessionTokenDetails` reports which single name matched.
- `src/server/auth/middleware.js`: no legacy-cookie migration or fallback in
  hosted mode (a `Domain=` cookie planted by a subdomain must not authenticate).
- `src/server/routes/auth.js`: issue current names; clear all four names on
  signout; `/me` returns the cookie token and sets a CSRF cookie if missing.
- `src/client/src/api/client.js`: read the prefixed CSRF cookie first, legacy second.

### 4. Proxy trust

- No production code change. Comment in `security.js` citing Vercel's documented
  overwrite behavior.
- `tests/server.test.js`: with `trustProxy: false`, differing
  `x-forwarded-for` values from one socket share a bucket.

### 5. PKCE and audit

- `src/server/auth/google.js`:
  - `createPkcePair()` → `{ codeVerifier, codeChallenge }` (S256);
  - `generateGoogleAuthUrl` requires `codeChallenge`, sends
    `code_challenge` + `code_challenge_method=S256`;
  - `verifyGoogleAuthCode` requires `codeVerifier`, calls
    `client.getToken({ code, codeVerifier })`.
- `src/server/routes/auth.js`:
  - `oauth_pkce` HttpOnly cookie (10 min), cleared with the other OAuth cookies;
  - callback passes the verifier and fails closed if missing;
  - `recordOAuthAudit` writes `oauth.google.signin.success` /
    `oauth.google.signin.failure` with `{ provider, reason, accountCreated, accountLinked }`
    only; audit failures never break sign-in.
  - `resolveGoogleUser` returns `{ user, accountCreated, accountLinked }`.
- `src/db/repositories.js` already provides `recordAuditEvent`.

### 6. `authError` cleanup

- `src/client/src/pages/AuthPage.jsx`: read once, then remove only `authError`
  with `history.replaceState`, preserving `page` and the hash.

## Tests to add/update

1. `tests/server.test.js`
   - session-cookie POST without CSRF → 403; with matching CSRF → allowed;
   - Bearer POST still works without CSRF;
   - all pre-auth endpoints (including trailing-slash sign-in) are exempt;
   - `trustProxy: false` ignores spoofed XFF.
2. `tests/auth.test.js`
   - signout with session cookie requires CSRF; send the token in the existing E2E;
   - rate limiter: shared store allowed/denied; store failure → 503;
   - two middleware instances sharing one repository enforce one combined limit;
   - verify-email, resend-verification, and reset-password use distinct keys;
   - malformed email/password/token returns 400, not 500;
   - prune method is called (optional).
3. `tests/google-auth.test.js`
   - authorization URL contains `code_challenge` + `S256`;
   - callback forwards the verifier;
   - missing verifier fails closed;
   - success/failure audit events contain no tokens/codes/emails.
4. `tests/frontend/google-auth.test.jsx`
   - `authError` displays once and is removed from the URL while `page=auth` stays.
5. `tests/session-cookie.test.js` (or extend google-auth)
   - hosted mode selects `__Host-` names; local selects legacy;
   - hosted mode ignores a planted legacy session/CSRF cookie without a DB lookup;
   - an existing `__Host-` session authenticates without rewriting cookies;
   - logout clears both current and legacy names.

## Verification

- `npm test` (backend)
- `npm run test:frontend`
- `npm run lint`
- `npm run build`
- Manual local smoke: sign-in/sign-out via a throwaway server only if needed.

## Deferred / needs operator action

- Real Google OAuth end-to-end: requires real Google Cloud credentials and a
  registered redirect URI.
- Cross-instance proof in production: requires a Vercel deployment and
  concurrent requests against two instances.
- Platform-level WAF rate limiting as an outer layer: dashboard/plan action.
- Session idle expiry redesign (`lastUsedAt`): separate migration.
- `request_budgets` pruning index `(scope_type, window_start)`: migration requiring
  operator approval; pruning currently filters by scope type and scans those rows.
- Global advisory lock serializes auth reservations with inspection traffic;
  consider a per-key lock or atomic upsert before high concurrency.
- `GET /auth/google/url` can still be hit cross-site to replace in-flight
  handshake cookies (login denial of service, not account hijack); consider
  reusing an unexpired handshake.
- OAuth failure audit rows can be created by unauthenticated forged callbacks;
  `audit_events` has no retention policy.
