# Technology choices

| Layer | Need | Alternatives | Choice and cost |
| --- | --- | --- | --- |
| Frontend | Explore traces and rankings | Static reports or interactive views | React and Vite support interactive comparisons but require client state management. |
| Backend | Share JavaScript models across HTTP and CLI | Separate modeling service or in-process library | Node.js and Express reuse one library. CPU work requires strict bounds. |
| Storage | Enforce ownership and quotas across instances | Local files or relational storage | PostgreSQL with Prisma supports transactions and constraints. Migrations require operational care. |
| Hosting | Publish a student demo | Local server or hosted functions | Vercel and Neon provide a public URL and persistent data. Connections and execution time are bounded. |

## Evidence

The [CI run](https://github.com/Faizan-902/LimitScope/actions/runs/51295581719) exercised three Node.js configurations and PostgreSQL migration and restore checks. It did not measure public traffic capacity. Review [D02](DECISIONS.md#d02-bounded-in-process-replay) if larger workloads cause delays.
