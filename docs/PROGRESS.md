# Progress log

## 2026-12-26 — Verify the local foundation

A clean copy of the working tree, including the local DOMException package, installed with npm 11.20.0 on Node.js 22.23.5. Prisma validation, seven migrations and migration status passed on disposable PostgreSQL 16.15. All 497 tests passed with zero skips (279 backend, 16 integration, 5 review, 112 E2E and 85 frontend). Lint, build and 11 benchmark trials completed. The dependency audit reported zero vulnerabilities.

The local API and Vite started. Health and readiness returned 200. Through the Vite proxy, a synthetic account simulated six requests, matched two models, created an experiment, previewed and saved CSV observations, generated a policy from matching evidence and retrieved a saved simulation. Pacing avoided 15 rejections in the 20-request fixture. The servers and disposable database were stopped afterward.

A repeat run on [efbfc00](https://github.com/Faizan-902/LimitScope/commit/efbfc00) confirmed the same results using an isolated PostgreSQL 16.15 instance on loopback port 5433 because Docker was unavailable. The dependency audit reported zero known vulnerabilities. [GitHub CI](https://github.com/Faizan-902/LimitScope/actions/runs/51940839241) passed all three Node.js jobs. The local workflow used simulated mail and HTTP requests through Vite. Hosted email delivery, a fresh interactive Google login and scheduled retention still need confirmation.

## 2026-12-23 — Publish the tested main branch

[Commit 87f9868](https://github.com/Faizan-902/LimitScope/commit/87f9868) passed [CI](https://github.com/Faizan-902/LimitScope/actions/runs/51295581719) on Node.js 22.13.0, 22 and 24. The production deployment served the dashboard, JavaScript, CSS and both readiness routes. The retention endpoint rejected an unauthenticated request. Hosted active inspection was disabled.

**Open work.** The owner manages the SMTP password. After replacement, verify account confirmation and recovery. Google OAuth configuration was visible, but an interactive sign-in is still unverified. Confirm scheduled retention separately.

## 2026-12-19 — Prepare hosted storage

Applied migration 007 to staging after a backup. Provisioned a separate production database and checked migration status, role permissions and retention in rolled-back transactions. SMTP authentication failed. See the [audit](audits/production-readiness-audit.md) and [D03](DECISIONS.md#d03-transactional-ownership-and-quotas).
