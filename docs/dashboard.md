# Dashboard

The React app lives in `src/client/`. It formats observable traces in the browser and sends analysis and persistence work to Express. During development, Vite proxies same-origin `/api/v1` requests to `127.0.0.1:3000`. Hosted deployments use the same API paths.

## Workspaces

Paths in the table are relative to `/api/v1`.

| View | What it does | Main API calls |
| --- | --- | --- |
| Overview | Shows API liveness and database readiness separately. Signed-in users see recent benchmarks and can look up a saved analysis by UUID. | `GET /health`, `GET /ready`, `GET /benchmarks`, analysis record lookups |
| API observations | Registers private profile metadata, previews passive CSV or JSON, and opens or deletes saved imports. | `/api-profiles`, `/api-profiles/:id/import-preview`, `/api-profiles/:id/imports`, `/observation-imports/:id` |
| Inspect API | Shows reported headers and offers bounded active inspection to verified profile owners with permission to test the endpoint. | `/api-profiles/:id/inspect`, `/api-profiles/:id/observe`, `/api-profiles/:id/inspections` |
| Simulation | Generates a virtual trace from one of five limiter models. Supports seeded random workloads, observation noise, and transfer to inference. | `POST /simulations`, `DELETE /simulations/:id` |
| Inference | Compares a finite parameter grid with a saved, simulated, or pasted trace. Shows ranked candidates and ambiguity evidence. | `POST /inference`, `DELETE /inference/:id` |
| Experiment selection | Ranks virtual schedules against an eligible saved inference or a supplied grid. Shows predictions and candidate separation. | `POST /experiments`, `DELETE /experiments/:id` |
| Benchmarks | Runs the fixed synthetic suite and presents saved summaries and trial metrics. | `POST /benchmarks`, `GET /benchmarks`, `GET /benchmarks/:id`, `DELETE /benchmarks/:id` |
| Client Policy Advisor | Restores or generates pacing and backoff guidance, exports policy files, and compares virtual policy outcomes. | `GET/POST /api-profiles/:id/policy`, `POST /api-profiles/:id/simulate-policy` |
| Compare APIs | Compares two owned profiles using available inspection, observation, and policy evidence. | `POST /api-profiles/compare` |
| History | Lists saved imports and inspection snapshots by profile. Reports quota changes when both snapshots contain a limit. | `GET /api-profiles/:id` |
| Account | Shows account identity and verification status. Supports resending verification and signing out. | `GET /auth/me`, `POST /auth/resend-verification`, `POST /auth/signout` |
| Sign in and registration | Handles email/password signup, sign-in, verification, password recovery, and optional Google sign-in. | `/auth/*` |

## Observable traces and saved records

The browser copies known trace metadata and each observation’s ID, timestamp, and accepted outcome before submitting inference or experiment selection. The server validates the full observable payload and applies the computation bounds. Among analysis runs, benchmarks have a list endpoint. Individual simulation, inference, and experiment runs can be looked up by UUID. [API reference](api.md)

Verification and password-reset email links open the matching form and prefill a single-use token. A workspace session that expires clears private state and prompts the user to sign in again. Browser API requests use same-origin cookies and the CSRF token for authenticated writes.

## Run locally

Start PostgreSQL and set `DATABASE_URL` and `DIRECT_URL` in a local `.env`.

```sh
npm ci
npx prisma generate
npx prisma migrate deploy
npm start
```

Run `npm run dev` in a second terminal and open [the local dashboard](http://127.0.0.1:5173). Run `npm run test:frontend` to check the UI or `npm run build` to write the static bundle to `dist/client`. Serve the frontend over HTTP so the browser can load its JavaScript modules.
