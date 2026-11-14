# Dashboard

The frontend is a React app served by Vite from `src/client/`. It does not import simulation or PostgreSQL modules. The browser sends same-origin `/api/v1` requests through the Vite proxy to Express on `127.0.0.1:3000`.

## Workspaces

- **Overview** checks the API liveness endpoint, lists the latest five benchmark summaries, shows results created in the current browser session, and lets a user retrieve any persisted record by its returned UUID.
- **Simulation** configures one of five models, a supported Phase 2 workload, request count, virtual duration, optional workload seed, and optional seeded observation noise. It shows the saved run ID, trace metadata, request-order outcome plot, and timestamped observation table. “Use in inference” opens the inference workspace while retaining the trace.
- **Inference** accepts the most recent simulation or a pasted trace, builds a finite parameter grid for selected models, displays a local candidate/evaluation estimate, then calls the existing inference endpoint. Results include the backend ranking, predicted outcomes, tied-best rows, and separate model, parameter, and observational-equivalence explanations.
- **Experiment selection** can use the most recent inference result with its matching trace, or a selected trace and candidate grid. It displays the backend’s recommended virtual timestamps, separation score, candidate predictions, and outcome groups. Explanatory copy is derived from the returned groups and separation counts; the client does not implement schedule-selection logic.
- **Benchmarks** runs only the server’s fixed benchmark, displays its measured summary and trial timings, and lists/retrieves saved benchmark summaries through the documented API.

## Observable traces

Before inference or experiment selection, `buildObservableTrace` copies only `schemaVersion`, the known trace metadata fields, and each observation’s `requestId`, `timestampMs`, and `accepted` value. Unknown top-level, metadata, workload, noise, and observation fields are discarded. The backend still performs the authoritative validation. No hidden truth or limiter configuration is sent with the trace.

## Saved data and limits

Simulation, inference, experiment, and benchmark operations display the IDs returned by the API. Only benchmarks have a list endpoint; the other record types can be retrieved by UUID through their existing `GET` routes. The dashboard does not invent historical listings for those records.

The UI mirrors server limits to give early feedback: 2,000 simulation requests, 100 inference candidates, 25,000 inference candidate-request evaluations, 20 experiment candidates, and at most 20 schedules with up to 10 requests each. Server validation remains authoritative. The backend’s finite search grid and fixed benchmark remain the source of computation and scores.

Authentication is available in both access modes. The dashboard shows a sign-in
gate where a workspace requires an account, supports email/password and optional
Google sign-in, and shows verification/reset forms. Verification and reset email
links use `?page=auth&mode=verify|reset&token=…`; `AuthPage` opens the matching
form and prefills the token. The frontend has no API-key or database environment
variables, and the stylesheet uses local system font stacks without remote assets.

## Commands

Start PostgreSQL, set `DATABASE_URL` and `DIRECT_URL` in a local `.env`, then:

```sh
npx prisma migrate deploy
npm start
```

In another terminal:

```sh
npm run dev
```

Open `http://127.0.0.1:5173`. Verify the frontend with `npm run test:frontend`
and build it with `npm run build`. Vite writes the static build to `dist/client`;
`vercel.json` configures the hosted build and static output.

Do not open `src/client/index.html` directly from the filesystem. The React module
entry point requires an HTTP server. The built entry has no localhost
instructions; it asks the browser to enable JavaScript when needed. If Express or
PostgreSQL is unavailable during development, Vite still serves the dashboard and
the UI displays a hosted-safe service error rather than local setup commands.
